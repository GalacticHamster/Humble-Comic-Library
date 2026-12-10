// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
(function () {
  'use strict';
  const D = globalThis.LibraryDownloads, P = globalThis.LibraryDownloadPaths;
  const $ = id => document.getElementById(id);
  const make = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  const text = (id, value) => { if ($(id).textContent !== value) $(id).textContent = value; };
  const error = e => text('dl-message', e.message);
  const click = (id, action) => $(id).addEventListener('click', () => Promise.resolve().then(action).catch(error));
  const button = (label, action, key) => {
    const node = make('button', { type: 'button', className: 'secondary', textContent: label });
    if (key) node.dataset.control = key;
    node.addEventListener('click', () => Promise.resolve().then(action).catch(error));
    return node;
  };
  function checkbox(label, checked, change, key, disabled = false) {
    const input = make('input', { type: 'checkbox', checked, disabled });
    input.dataset.control = key;
    input.addEventListener('change', () => change(input.checked));
    return make('label', {}, input, ' ', label);
  }
  let libraryFocusKey;
  function retain(container, render) {
    const key = container.contains(document.activeElement) && document.activeElement.dataset.control;
    render();
    if (!key) return;
    if (!restoreFocus(container, key) && container.id === 'dl-purchases') libraryFocusKey = key;
  }
  function restoreFocus(container, key) {
    const target = [...container.querySelectorAll('[data-control]')].find(e => e.dataset.control === key);
    if (!target) return false;
    target.focus({ preventScroll: true });
    return document.activeElement === target;
  }
  function pager(container, page, next, change) {
    retain(container, () => {
      const previous = button('Previous', () => change(page - 1), 'previous');
      const more = button('Next', () => change(page + 1), 'next');
      previous.disabled = page === 0;
      more.disabled = !next;
      container.replaceChildren(previous, make('span', { textContent: 'Page ' + (page + 1) }), more);
    });
  }
  async function request(op, data = {}) {
    const reply = await chrome.runtime.sendMessage({ type: 'HCL_DL', op, ...data });
    if (!reply?.ok) throw Error(reply?.error ?? 'Reload this page and try again.');
    return reply.result;
  }
  const n = value => Number(value ?? 0).toLocaleString();
  const plural = (value, one, many = one + 's') => n(value) + ' ' + (value === 1 ? one : many);
  const bytes = value => D.formatBytes(value ?? NaN);
  const locale = value => value ? new Date(value).toLocaleString() : '';
  const option = (value, label) => make('option', { value, textContent: label });
  const types = { book: 'Books', comic: 'Comics and manga', audiobook: 'Audiobooks', game: 'Games', software: 'Software', video: 'Videos', unknown: 'Other or unclassified' };
  const availability = {
    pending: 'Check pending', failed: 'Needs another check', unread: 'File information not checked', stale: 'Earlier or incomplete file information',
    verified: 'Download files listed', 'no-files': 'No direct files found'
  };
  const reason = {
    'provider-unavailable': 'Open a signed-in Humble Library tab to continue.', 'library-sync': 'Waiting for the Humble Library sync to finish.',
    signin: 'Sign in to Humble, then resume the downloads.', account: 'Sign in to the Humble account associated with this saved library.',
    'account-unavailable': 'Confirm the signed-in Humble account, then resume.',
    incompatible: 'This version could not read Humble’s file information.', 'rate-limited': 'Humble asked for fewer requests. Work will continue after a pause.',
    'paused-by-request': 'Paused by you.', 'disk-full': 'The browser reported insufficient space. Free some space before resuming.',
    FILE_NO_SPACE: 'The browser reported insufficient space.', 'not-entitled': 'This file is no longer listed for the saved account.',
    'file-missing': 'Humble no longer lists the file.', 'ambiguous-start': 'The browser may already have started this file. Check your folder before trying again.',
    'ambiguous-transfer': 'Several browser transfers could match this file. Check your folder before trying again.',
    'transfer-not-found': 'The browser no longer lists this transfer. Check your folder before trying again.',
    'size-mismatch': 'The saved file size differs from Humble’s listing. Verify that you received the intended file before confirming it.',
    'migrated-without-transfer': 'The browser no longer lists this older transfer. Check your folder before trying again.',
    'link-request-limit': 'Humble did not provide a link after several tries.', 'transfer-limit': 'Automatic retries were exhausted.',
    'permission-revoked': 'Download permission was removed.', 'account-changed': 'The saved account changed.',
    migrated: 'Pending work from an older version.', 'held-by-request': 'Held by you.'
  };
  let view = 'library', status, inventory, libraryPage = 0, planPage = 0, plan, revision = 0, generation = 0;
  let initialized = false, inventoryDigest = '', polling = false, refreshRequested = false, starting = false, inventoryRequest = 0, lastInventoryRead = 0;
  let activityPurchases = null, activityRequest = 0, activitySignature = '';
  const selected = new Map(), overrides = new Map(), picked = new Set(), open = new Set(), nestedPages = new Map(), cachedFiles = new Map();
  const account = () => inventory?.accountId ?? null;
  const keyOf = (purchase, item) => purchase + '/' + item;
  const selection = () => [...selected.entries()].filter(([, ids]) => ids.size);
  const enabled = () => status?.permission && status.experimental;
  function availabilityOf(p) {
    if (p.detailsStatus === 'pending' || p.detailsStatus === 'failed') return p.detailsStatus;
    if (!p.detailsLoadedAt) return 'unread';
    if (p.detailsStatus === 'partial' || Date.now() - Date.parse(p.detailsLoadedAt) > 30 * 86400000) return 'stale';
    return p.verifiedFiles ? 'verified' : 'no-files';
  }
  function filtered() {
    const search = $('dl-search').value.trim().toLocaleLowerCase(), media = $('dl-media').value, state = $('dl-availability').value;
    const match = value => value?.toLocaleLowerCase().includes(search);
    const rows = (inventory?.purchases ?? []).filter(p => (!state || availabilityOf(p) === state) && (!activityPurchases || activityPurchases.has(p.purchaseId))).map(p => ({
      p, items: p.items.filter(i => (!media || i.contentType === media) && (!search || match(p.title) || match(i.title)))
    })).filter(row => row.items.length);
    if ($('dl-sort').value === 'newest') rows.sort((a, b) => (Date.parse(b.p.purchasedAt) || 0) - (Date.parse(a.p.purchasedAt) || 0));
    return rows;
  }
  function invalidate(keepIncremental = false) {
    revision++;
    if (!keepIncremental) incremental = null;
    if (plan) text('dl-plan-summary', 'Review the plan again after changing the selection or preferences.');
    plan = null;
    picked.clear();
    $('dl-start').disabled = true;
    $('dl-plan-list').replaceChildren();
    $('dl-plan-pages').replaceChildren();
    $('dl-unresolved-box').hidden = true;
  }
  function selectionStatus() {
    const list = selection();
    text('dl-selection', plural(list.reduce((sum, [, ids]) => sum + ids.size, 0), 'title') + ' selected in ' + plural(list.length, 'purchase') + '.');
  }
  function choose(p, items, checked) {
    const ids = selected.get(p.purchaseId) ?? new Set();
    for (const i of items) if (i.admitted) {
      if (checked) ids.add(i.itemId);
      else { ids.delete(i.itemId); overrides.delete(keyOf(p.purchaseId, i.itemId)); }
    }
    if (ids.size) selected.set(p.purchaseId, ids);
    else selected.delete(p.purchaseId);
  }
  function selectRows(rows) {
    for (const { p, items } of rows) choose(p, items, true);
    invalidate(); selectionStatus(); renderLibrary(); schedulePreview();
  }
  function pageList(host, key, items, size, render, change = () => {}) {
    const page = Math.min(nestedPages.get(key) ?? 0, Math.max(0, Math.ceil(items.length / size) - 1));
    const start = page * size;
    retain(host, () => {
      host.replaceChildren(...items.slice(start, start + size).map(render));
      if (items.length > size) {
        const controls = make('div', { className: 'actions dl-pages' });
        host.append(controls);
        pager(controls, page, start + size < items.length, next => {
          nestedPages.set(key, next);
          pageList(host, key, items, size, render, change);
          change();
        });
      }
    });
  }
  function disclosure(label, key, body, fill) {
    const summary = make('summary', { textContent: label });
    summary.dataset.control = 'open/' + key;
    const details = make('details', { className: 'dl-row', open: open.has(key) }, summary, body);
    details.addEventListener('toggle', () => {
      if (details.open) {
        open.add(key);
        Promise.resolve(fill()).then(() => {
          if (libraryFocusKey && document.activeElement === document.body && restoreFocus(body, libraryFocusKey)) libraryFocusKey = null;
        }).catch(error);
      }
      else { open.delete(key); body.replaceChildren(); }
    });
    return details;
  }
  function titleRow(p, item, updatePurchase) {
    const key = keyOf(p.purchaseId, item.itemId), scope = account();
    const files = make('div', { className: 'dl-children' });
    const box = checkbox('Select ' + item.title, selected.get(p.purchaseId)?.has(item.itemId) ?? false, checked => {
      choose(p, [item], checked); updatePurchase(); invalidate(); selectionStatus();
    }, 'title/' + key, !item.admitted);
    const row = disclosure(item.title, key, files, fill);
    row.insertBefore(box, files);
    async function fill() {
      if (!item.admitted || !p.detailsLoadedAt) {
        files.textContent = item.admitted ? 'Check this purchase to list its files.' : 'No verified direct-download entitlement for this title.';
        return;
      }
      if (!cachedFiles.has(key)) cachedFiles.set(key, request('files', { purchaseId: p.purchaseId, itemId: item.itemId, expectedAccount: scope })
        .catch(err => { cachedFiles.delete(key); throw err; }));
      const rows = await cachedFiles.get(key);
      if (!row.open || !row.isConnected || scope !== account()) return;
      if (!rows.length) { files.textContent = 'No verified files are listed for this title. If the purchase is unresolved, check it again.'; return; }
      pageList(files, 'files/' + key, rows, 12, f => checkbox(f.fileName + ' · ' + bytes(f.expectedSize) + (f.stale ? ' · Earlier information' : ''),
        overrides.get(key)?.has(f.fileKey) ?? false, checked => {
          const set = overrides.get(key) ?? new Set();
          if (checked) set.add(f.fileKey); else set.delete(f.fileKey);
          if (set.size) { overrides.set(key, set); choose(p, [item], true); } else choose(p, [item], false);
          box.firstChild.checked = set.size > 0;
          updatePurchase(); invalidate(); selectionStatus();
        }, 'file/' + f.fileKey));
      files.prepend(make('p', { className: 'dl-muted', textContent: 'Choose specific files to override the preferred formats for this title.' }));
    }
    return row;
  }
  function renderLibrary() {
    const rows = filtered();
    libraryPage = Math.min(libraryPage, Math.max(0, Math.ceil(rows.length / 12) - 1));
    const start = libraryPage * 12;
    text('dl-inventory-status', inventory?.bound ? plural(rows.length, 'matching purchase') + ' of ' + n(inventory.purchases.length) + ' with direct-download entries.'
      : 'Sync your Humble Library to find direct downloads. Older orders alone cannot authorize downloads.');
    const host = $('dl-purchases');
    retain(host, () => host.replaceChildren(...rows.slice(start, start + 12).map(({ p, items }) => {
      const list = make('div', { className: 'dl-children' }), eligible = items.filter(i => i.admitted);
      const box = checkbox('Select ' + (items.length === p.items.length ? 'all eligible titles in ' : 'matching titles in ') + (p.title ?? 'purchase'),
        false, checked => { choose(p, eligible, checked); invalidate(); selectionStatus(); renderLibrary(); }, 'purchase/' + p.purchaseId, !eligible.length);
      const update = () => {
        const ids = selected.get(p.purchaseId);
        box.firstChild.checked = eligible.length > 0 && eligible.every(i => ids?.has(i.itemId));
        box.firstChild.indeterminate = !box.firstChild.checked && eligible.some(i => ids?.has(i.itemId));
      };
      const details = disclosure((p.title ?? 'Humble purchase') + ' · ' + availability[availabilityOf(p)], 'p/' + p.purchaseId, list,
        () => pageList(list, 'titles/' + p.purchaseId, items, 16, i => titleRow(p, i, update)));
      update();
      details.insertBefore(box, list);
      return details;
    })));
    pager($('dl-purchase-pages'), libraryPage, start + 12 < rows.length, page => { libraryPage = page; renderLibrary(); });
  }

  async function loadInventory() {
    const gen = generation, attempt = ++inventoryRequest, next = await request('inventory');
    if (gen !== generation || attempt !== inventoryRequest) return;
    lastInventoryRead = Date.now();
    const changed = inventory?.accountId !== next.accountId;
    inventory = next;
    text('dl-account', next.bound ? 'Saved account · ' + (next.accountLabel || 'Humble Library') : 'No synced Humble account');
    if (changed) {
      generation++;
      libraryFocusKey = null;
      selected.clear(); overrides.clear(); open.clear(); nestedPages.clear(); pending.clear(); queueRows.clear();
      $('dl-queue').replaceChildren(); $('dl-sessions').replaceChildren(); $('dl-history').replaceChildren();
      libraryPage = queuePage = 0;
      invalidate();
      activityPurchases = $('dl-download-filter').value ? new Set() : null;
      activitySignature = '';
      if (next.accountId) await loadPolicy();
    }
    if (attempt !== inventoryRequest) return;
    cachedFiles.clear();
    const allowed = new Map(next.purchases.map(p => [p.purchaseId, new Set(p.items.filter(i => i.admitted).map(i => i.itemId))]));
    for (const [id, items] of selection()) for (const item of items) if (!allowed.get(id)?.has(item)) {
      items.delete(item);
      overrides.delete(keyOf(id, item));
      invalidate();
    }
    if (!initialized) {
      initialized = true;
      const params = new URLSearchParams(location.search), id = params.get('purchase'), title = params.get('title');
      const p = next.purchases.find(p => p.purchaseId === id);
      if (p && (!params.has('account') || params.get('account') === next.accountId)) {
        const items = p.items.filter(i => !title || i.itemId === title);
        choose(p, items, true);
        open.add('p/' + id);
        if (title) open.add(keyOf(id, title));
        if (items.some(i => i.admitted)) {
          if (p.detailsLoadedAt) await buildPlan();
          else { $('dl-discovery').open = true; text('dl-load-status', 'Check the selected purchase to find its files.'); }
        }
      } else if (id) text('dl-message', 'This selection is unavailable for the active account.');
    }
    selectionStatus();
    renderLibrary();
    if (view === 'completed' && changed) await loadHistory(true);
  }
  async function loadPurchaseActivity() {
    const id = ++activityRequest, kind = $('dl-download-filter').value, scope = account();
    const purchaseIds = kind && scope ? await request('purchase-activity', { kind, expectedAccount: scope }) : [];
    if (id !== activityRequest || scope !== account()) return;
    activityPurchases = kind ? new Set(purchaseIds) : null;
    renderLibrary();
  }
  const fields = { layout: 'dl-org-layout', date: 'dl-org-date', undated: 'dl-org-undated', bundleName: 'dl-org-bundle', fileName: 'dl-org-file' };
  let shown = P.normalizeOrganization(), previewTimer;
  function showOrganization(org) {
    shown = org;
    $('dl-org-root').value = org.root;
    for (const [key, id] of Object.entries(fields)) $(id).value = org[key];
    $('dl-org-strip').checked = org.stripPrefix;
  }
  const organization = () => ({ categories: shown.categories, bundleMax: shown.bundleMax, root: $('dl-org-root').value,
    ...Object.fromEntries(Object.entries(fields).map(([key, id]) => [key, $(id).value])), stripPrefix: $('dl-org-strip').checked });
  const formats = () => ({
    mode: $('dl-mode').value, supplemental: $('dl-supplemental').checked, redownload: $('dl-redownload').checked,
    preferences: Object.fromEntries(Object.keys(D.DEFAULT_POLICY.preferences).map(kind => [kind, $('dl-format-' + kind).value.toLowerCase().split(/[ ,]+/u).filter(Boolean)]))
  });
  async function loadPolicy() {
    const gen = generation, policy = await request('policy');
    if (gen !== generation) return;
    showOrganization(policy.organization);
    $('dl-org-preset').value = 'custom';
    $('dl-mode').value = policy.formats.mode === 'all' ? 'all' : 'preferred';
    $('dl-supplemental').checked = policy.formats.supplemental !== false;
    for (const [kind, defaults] of Object.entries(D.DEFAULT_POLICY.preferences)) {
      $('dl-format-' + kind).value = (policy.formats.preferences?.[kind] ?? defaults).map(s => s.toUpperCase()).join(', ');
    }
  }
  function schedulePreview() {
    clearTimeout(previewTimer);
    if (view === 'preferences') previewTimer = setTimeout(() => preview().catch(e => text('dl-org-status', e.message)), 140);
  }
  async function preview() {
    const gen = generation, org = P.normalizeOrganization(organization()), before = JSON.stringify(org);
    const sample = selection().slice(0, 4), ids = sample.map(([id]) => id);
    let rows = [];
    if (ids.length && account()) {
      const result = await request('preview', { purchaseIds: ids, itemIds: sample.flatMap(([, titles]) => [...titles]), organization: org, expectedAccount: account() });
      if (gen !== generation || before !== JSON.stringify(P.normalizeOrganization(organization()))) return;
      rows = result.folders.filter(f => f.example);
    }
    if (rows.length) {
      text('dl-org-status', 'Paths for selected purchases. Assigned folders keep their saved names when Humble updates a title.');
    } else {
      const purchase = { title: "Humble Comics Bundle: Kurt Busiek's Astro City: The 30th Anniversary by Image Comics", purchasedAt: '2026-10-28T00:00:00Z', itemKinds: { comic: 2 } };
      const file = { fileKey: 'example', itemTitle: 'Astro City Volume 1', fileName: 'Astro City Volume 1.pdf', contentType: 'comic' };
      rows = [{ example: P.purchasePaths({ files: [file], purchase, policy: org, folder: P.bundleFolder(purchase, org) }).paths.get('example') }];
      text('dl-org-status', 'Example using a dated comic purchase. Select a purchase with checked files for its actual path.');
    }
    $('dl-org-list').replaceChildren(...rows.map(f => make('li', { className: 'dl-path', textContent: f.example +
      (f.state === 'existing' ? ' (saved folder)' : f.state === 'new-with-suffix' ? ' (name already used)' : '') })));
  }
  const chosenRows = () => plan?.response.entries.filter(r => picked.has(r.fileKey)) ?? [];
  function sizeText(rows) {
    const total = rows.reduce((sum, row) => sum + (row.expectedSize ?? 0), 0);
    const unknown = rows.filter(r => r.expectedSize == null).length;
    return bytes(total) + ' known' + (unknown ? ', plus ' + plural(unknown, 'file') + ' of unknown size' : '');
  }
  // Set by the backup view: an incremental plan (evidence categories) instead of an ordinary one.
  let incremental = null;
  async function buildPlan() {
    const list = selection(), gen = generation, current = ++revision;
    if (!list.length) { text('dl-plan-summary', 'Select at least one title or purchase.'); return; }
    const payload = { ...(incremental ? { incremental } : {}), purchaseIds: list.map(([id]) => id), itemIds: [...new Set(list.flatMap(([, ids]) => [...ids]))],
      policy: formats(), organization: organization(), expectedAccount: account() };
    $('dl-start').disabled = true;
    text('dl-plan-summary', 'Preparing the plan…');
    const response = await request('plan', payload);
    if (gen !== generation || current !== revision) return;
    plan = { payload, response };
    picked.clear();
    for (const r of response.entries) {
      const override = overrides.get(keyOf(r.purchaseId, r.itemId));
      if (r.selectable && (override ? override.has(r.fileKey) : r.include)) picked.add(r.fileKey);
    }
    planPage = 0;
    renderPlan();
    $('dl-unresolved-box').hidden = !response.unresolved.length;
    text('dl-unresolved-summary', plural(response.unresolved.length, 'title or purchase') + ' needs a file check');
    const labels = { unchecked: 'File information has not been checked', 'not-accessible': 'No verified access', 'missing-at-provider': 'Humble did not list this title',
      'no-direct-download': 'No direct download', 'not-in-library': 'Sync the Humble Library to check this title', unresolved: 'File details could not be verified' };
    $('dl-unresolved').replaceChildren(...response.unresolved.slice(0, 40).map(r => make('li', { textContent: (r.title ?? 'Purchase') + ' · ' + (labels[r.resolution] ?? 'File information unresolved') })));
  }
  const categoryNames = { 'completed-before': 'Downloaded before', 'already-queued': 'Already queued', 'changed-since-download': 'Changed at Humble',
    'new-purchase': 'Purchased since the last backup', 'newly-listed': 'Listed since the last backup', 'not-recorded': 'No completion recorded', missing: 'Missing from the checked folder',
    changed: 'Changed at Humble since your copy', 'needs-verification': 'Recorded elsewhere; not found in a check yet', uncertain: 'Uncertain match in the checked folder',
    satisfied: 'Already in the backup', differs: 'Present, but different from Humble’s listing', 'equivalent-present': 'Identical content already in the backup under another purchase', 'equivalent-downloaded': 'Identical content already downloaded for another purchase', 'satisfied-imported': 'Recorded in imported history', 'failed-before': 'Previously unsuccessful', queued: 'Already queued' };
  function planSummary() {
    if (!plan) return;
    const { response } = plan, rows = chosenRows();
    const titles = new Set(rows.map(r => keyOf(r.purchaseId, r.itemId))).size, purchases = new Set(rows.map(r => r.purchaseId)).size;
    text('dl-plan-summary', plural(rows.length, 'file') + ' from ' + plural(titles, 'title') + ' in ' + plural(purchases, 'purchase') + ' · ' + sizeText(rows) + '. ' +
      (response.policy.mode === 'all' ? 'All formats by default. ' : 'Preferred formats by default. ') +
      (incremental ? 'Incremental plan: ' + Object.entries(response.entries.reduce((o, r) => { o[r.status] = (o[r.status] ?? 0) + 1; return o; }, {})).map(([k, v]) => n(v) + ' ' + (categoryNames[k] ?? k).toLowerCase()).join(' · ') + '. ' : '') +
      plural(response.entries.filter(r => r.status === 'completed-before' && !picked.has(r.fileKey)).length, 'completed file') + ' skipped, ' +
      n(response.entries.filter(r => r.status === 'already-queued').length) + ' already queued, ' +
      n(rows.filter(r => r.status === 'changed-since-download').length) + ' chosen files changed at Humble, ' +
      n(response.unresolved.length) + ' need a file check. Folder: ' + currentOrganization() + '.' +
      // Humble lists some files with no content; they are shown here and never downloaded.
      (response.excluded.some(x => x.reason === 'provider-empty-file') ? ' ' + plural(response.excluded.filter(x => x.reason === 'provider-empty-file').length, 'file') + ' that Humble lists as empty (0 bytes) ' + (response.excluded.filter(x => x.reason === 'provider-empty-file').length === 1 ? 'is' : 'are') + ' not included.' : ''));
    $('dl-start').disabled = starting || !rows.length || !enabled();
  }
  function currentOrganization() {
    return [plan.response.organization.root, P.LAYOUTS[plan.response.organization.layout]].join(' · ');
  }
  function renderPlan() {
    const start = planPage * 32, rows = plan.response.entries, list = $('dl-plan-list');
    retain(list, () => list.replaceChildren(...rows.slice(start, start + 32).map(r => {
      const note = categoryNames[r.status];
      return make('div', { className: 'dl-row' }, checkbox(r.itemTitle + ' · ' + r.fileName, picked.has(r.fileKey), on => {
        if (on) picked.add(r.fileKey); else picked.delete(r.fileKey);
        planSummary();
      }, 'plan/' + r.fileKey, !r.selectable), make('p', { className: 'dl-path', textContent: r.target }),
      make('small', { textContent: r.format.toUpperCase() + ' · ' + bytes(r.expectedSize) + (r.supplemental ? ' · Supplement' : '') +
        (r.stale ? ' · Earlier file information' : '') + (note ? ' · ' + note : r.include ? '' : ' · Optional file') }));
    })));
    pager($('dl-plan-pages'), planPage, start + 32 < rows.length, page => { planPage = page; renderPlan(); });
    planSummary();
  }
  async function start() {
    if (starting || !plan || $('dl-start').disabled) return;
    const current = plan, rows = chosenRows();
    const large = rows.length > 25 || rows.reduce((sum, r) => sum + (r.expectedSize ?? 0), 0) > 5 * 1024 ** 3;
    if (large && !confirm('Start ' + plural(rows.length, 'file') + ' (' + sizeText(rows) + ')? Check the browser’s download directory and free space.')) return;
    starting = true;
    $('dl-start').disabled = true;
    try {
      const result = await request('enqueue', { ...current.payload, stamp: current.response.stamp, fileKeys: rows.map(r => r.fileKey), confirmedLarge: large, label: plural(rows.length, 'file') });
      invalidate();
      text('dl-plan-summary', '');
      text('dl-message', plural(result.added, 'file') + ' queued.');
      await showView('activity');
    } catch (e) { invalidate(); text('dl-start-status', e.message); }
    finally { starting = false; planSummary(); }
  }

  const stateNames = { queued: 'Waiting', signing: 'Getting download link', starting: 'Starting', downloading: 'Downloading', paused: 'Paused',
    'retry-wait': 'Waiting to retry', review: 'Needs review', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled', 'needs-signin': 'Sign-in needed', unresolved: 'Unavailable' };
  const groups = { open: ['queued', 'signing', 'starting', 'downloading', 'paused', 'retry-wait'], problems: ['review', 'failed', 'needs-signin', 'unresolved'], finished: ['completed', 'cancelled'] };
  const queueRows = new Map(), pending = new Set(), sampled = new Map();
  let queuePage = 0, historyIndex = 0, historyCursor = [null], historyTimer, historyRequest = 0;
  const queueStates = () => groups[$('dl-queue-filter').value];
  async function command(action, ids) {
    await request('command', { action, ids, expectedAccount: account() });
    await refresh(true);
  }
  async function renderSessions() {
    const scope = account(), rows = await request('sessions');
    if (scope !== account() || view !== 'activity') return;
    const list = rows.filter(s => s.open || s.counts.failed || s.counts.unresolved)
      .sort((a, b) => Number(b.status === 'held') - Number(a.status === 'held') || b.createdAt.localeCompare(a.createdAt));
    pageList($('dl-sessions'), 'sessions', list, 15, s => {
      const run = async action => {
        if (action === 'release' && !confirm('Release this group of ' + plural(s.open, 'unfinished file') + '? Review any uncertain transfers separately.')) return;
        if (action === 'cancel' && !confirm('Cancel unfinished files in this group? Completed files stay on disk.')) return;
        await request('session-command', { sessionId: s.id, action, expectedAccount: scope });
        await refresh(true);
      };
      const active = (s.counts.downloading ?? 0) + (s.counts.signing ?? 0) + (s.counts.starting ?? 0);
      const failures = (s.counts.failed ?? 0) + (s.counts.unresolved ?? 0) + (s.counts.review ?? 0);
      return make('article', { className: 'dl-row' }, make('strong', { textContent: (s.label ?? 'Download group') + ' · ' + locale(s.createdAt) }),
        make('p', { textContent: s.status === 'held' ? 'Held. ' + (reason[s.held?.reason] ?? 'Review before releasing.') : s.open ? 'Authorized' : 'Finished' }),
        make('p', { textContent: n(s.counts.completed) + ' completed of ' + n(s.planned) + ' · ' + n(active) + ' active · ' +
          n(Math.max(0, s.open - active - (s.counts.review ?? 0))) + ' waiting · ' + n(failures) + ' need attention. ' + bytes(s.bytesComplete) +
          ' completed, ' + bytes(s.bytesRemaining) + ' known for unfinished files' + (s.unknownRemaining ? ' plus ' + plural(s.unknownRemaining, 'file') + ' of unknown size' : '') + '.' }),
        make('div', { className: 'dl-item-actions' }, s.open ? button(s.status === 'held' ? 'Review and release group' : 'Hold new transfers',
          () => run(s.status === 'held' ? 'release' : 'hold'), 'group/' + s.id) : '', s.open ? button('Cancel unfinished files', () => run('cancel'), 'cancel/' + s.id) : ''));
    });
    if (!list.length) $('dl-sessions').textContent = 'No groups need attention.';
  }
  function queueRow(item) {
    const actions = make('div', { className: 'dl-item-actions' });
    const action = (label, op, confirmation) => actions.append(button(label, () => {
      if (!confirmation || confirm(confirmation)) return command(op, [item.id]);
    }, item.id + '/' + op));
    if (['downloading', 'queued', 'retry-wait'].includes(item.state)) action('Pause', 'pause');
    if (item.state === 'paused') action('Resume', 'resume');
    if (['failed', 'unresolved', 'cancelled', 'needs-signin'].includes(item.state)) action('Retry this file', 'retry', 'Try this file again? This authorizes a new set of attempts.');
    if (item.state === 'review') {
      if (item.review?.reason === 'size-mismatch') {
        action('Confirm this is the intended file', 'review-mark-complete', 'Confirm that you checked the saved file and want to keep it despite the size difference.');
      } else {
        action('Confirm file is in my folder', 'review-mark-complete', 'Confirm that you found the completed file in your download folder.');
      }
      action('Authorize another download', 'review-download-again', 'Another transfer may create a duplicate. Continue with this file?');
    }
    if (!['completed', 'failed', 'cancelled', 'unresolved'].includes(item.state)) {
      action('Cancel', 'cancel');
      actions.prepend(checkbox('Select to cancel', pending.has(item.id), on => {
        if (on) pending.add(item.id); else pending.delete(item.id);
        $('dl-cancel-selected').disabled = pending.size === 0;
      }, item.id + '/selected'));
    }
    const progress = make('p', { className: 'dl-muted' }), bar = make('progress', { hidden: true });
    bar.setAttribute('aria-label', 'Download progress for ' + item.itemTitle);
    return { progress, bar, node: make('article', { className: 'dl-row' },
      make('strong', { textContent: item.itemTitle }), make('p', { textContent: item.purchaseTitle ?? '' }),
      make('p', { className: 'dl-path', textContent: item.target }),
      make('p', { textContent: (stateNames[item.state] ?? 'Waiting') + ' · ' + (item.format ?? '').toUpperCase() + ' · ' + bytes(item.expectedSize) }),
      make('p', { textContent: reason[item.review?.reason ?? item.error] ?? (item.error && ['failed', 'unresolved'].includes(item.state) ? 'The browser or Humble could not finish this transfer.' : '') }),
      progress, bar, actions) };
  }
  let lastActivityShape = '';
  function renderQueue() {
    const c = status.counts, items = status.items;
    text('dl-queue-status', n(c.signing + c.starting + c.downloading) + ' active · ' + n(c.queued + c['retry-wait'] + c.paused) + ' waiting or paused · ' +
      n(c.completed) + ' completed · ' + n(c.review + c.failed + c.unresolved + c['needs-signin']) + ' need attention. ' +
      (status.paused ? 'New transfers are paused. ' : '') + (reason[status.blocked?.reason] ?? '') +
      (status.cooldownUntil > Date.now() ? ' Humble requested a pause before the next transfer.' : '') + (status.heldSessions ? ' ' + plural(status.heldSessions, 'group') + ' held.' : ''));
    $('dl-safety').hidden = $('dl-safety-reset').hidden = !status.safetyStop;
    text('dl-safety', status.safetyStop ? 'Downloads stopped as a precaution after unexpected transfer activity. Check your browser downloads before continuing.' : '');
    const host = $('dl-queue'), now = performance.now(), nodes = [];
    for (const item of items) {
      const signature = JSON.stringify([item.state, item.target, item.review, item.error]);
      let row = queueRows.get(item.id);
      if (!row || row.signature !== signature) {
        row = { signature, ...queueRow(item) };
        queueRows.set(item.id, row);
      }
      const p = item.progress, previous = sampled.get(item.id);
      row.bar.hidden = !(p?.total > 0 && p.received !== null);
      if (!row.bar.hidden) { row.bar.max = p.total; row.bar.value = p.received; }
      if (p?.received != null) {
        const speed = previous && now > previous.at && p.received > previous.bytes ? (p.received - previous.bytes) * 1000 / (now - previous.at) : null;
        sampled.set(item.id, { bytes: p.received, at: now });
        row.progress.textContent = bytes(p.received) + ' received' + (p.total > 0 ? ' of ' + bytes(p.total) : '') +
          (item.state === 'downloading' && speed ? ' · about ' + bytes(speed) + '/s' + (p.total > p.received ? ' · about ' + Math.ceil((p.total - p.received) / speed) + ' s remaining' : '') : '');
      } else row.progress.textContent = '';
      nodes.push(row.node);
    }
    const visible = new Set(items.map(i => i.id));
    for (const id of queueRows.keys()) if (!visible.has(id)) { queueRows.delete(id); sampled.delete(id); }
    if (nodes.length !== host.childElementCount || nodes.some((node, index) => node !== host.children[index])) retain(host, () => host.replaceChildren(...nodes));
    const total = queueStates().reduce((sum, state) => sum + c[state], 0);
    if (queuePage > 0 && queuePage * 40 >= total) queuePage = Math.max(0, Math.ceil(total / 40) - 1);
    const pageKey = queuePage + ':' + (total > (queuePage + 1) * 40);
    if ($('dl-queue-pages').dataset.key !== pageKey) {
      $('dl-queue-pages').dataset.key = pageKey;
      pager($('dl-queue-pages'), queuePage, total > (queuePage + 1) * 40, page => { queuePage = page; return refresh(); });
    }
  }

  async function loadHistory(reset = false) {
    if (reset) { historyCursor = [null]; historyIndex = 0; }
    if (!account()) { text('dl-history-status', 'No saved account.'); return; }
    const gen = ++historyRequest, scope = account();
    const page = await request('history-page', { expectedAccount: scope, after: historyCursor[historyIndex],
      search: $('dl-history-search').value, media: $('dl-history-media').value, format: $('dl-history-format').value.trim().toLowerCase(),
      date: $('dl-history-date').value, discrepancy: $('dl-history-discrepancy').checked, evidence: $('dl-history-evidence').value });
    if (gen !== historyRequest || scope !== account()) return;
    if (page.discrepancies !== null) text('dl-history-status', plural(page.discrepancies, 'filename difference') + (page.countedAll ? ' in saved history.' : ' in the history checked so far.'));
    $('dl-history').replaceChildren(...page.entries.map(r => {
      // The browser's own download list: what it last knew about the file, never a check on disk. When
      // it no longer lists a matching download (history cleared, file moved, another download under
      // the same number), its actions are unavailable; this record is kept either way.
      const presence = make('span', { role: 'status' }), gone = 'The browser no longer lists this download, so it cannot show the file. This record is kept; check a backup folder to confirm the file.';
      const show = button('Show in browser download folder', async () => {
        try { await request('show-completed', { fileKey: r.fileKey, expectedAccount: scope }); }
        catch { show.disabled = true; presence.textContent = gone; }
      });
      const actions = make('div', { className: 'dl-item-actions' }, button('Check browser file status', async () => {
        const state = (await request('presence', { fileKeys: [r.fileKey], expectedAccount: scope }))[r.fileKey];
        presence.textContent = { 'browser-reports-present': 'The browser lists this file as present (its last known state, not a check on disk).', 'browser-reports-missing': 'The browser lists this file as moved or deleted. This record is kept.' }[state] ?? gone;
        show.disabled = state !== 'browser-reports-present';
      }), show, presence);
      return make('article', { className: 'dl-row' }, make('strong', { textContent: r.itemTitle }), make('p', { textContent: (r.purchaseTitle ?? '') + ' · ' + locale(r.completedAt) }),
        make('p', { className: 'dl-path', textContent: r.intendedPath ?? r.intendedName ?? '' }),
        r.nameDiffers ? make('p', { className: 'dl-warning', textContent: 'Expected ' + (r.format ?? 'unknown').toUpperCase() +
          ' · Requested ' + r.intendedName + ' · Browser saved ' + r.actualName + '. Check the file before renaming it manually.' }) : '',
        make('p', { textContent: (r.evidence === 'user-confirmed' ? 'Confirmed by you' : 'Browser reported complete') + ' · ' + bytes(r.bytes) +
          (r.sizeCheck === 'matches-expected' ? ' · Size matches provider' : r.sizeCheck === 'differs-from-expected' ? ' · Size differs from provider' : '') }), actions);
    }));
    if (!page.entries.length) $('dl-history').textContent = 'No completed downloads match.';
    historyCursor[historyIndex + 1] = page.after;
    pager($('dl-history-pages'), historyIndex, Boolean(page.after), index => { historyIndex = index; return loadHistory(); });
  }
  async function discover(mode) {
    const ids = selection().map(([id]) => id);
    if (mode === 'selected' && !ids.length) { text('dl-load-status', 'Select a purchase first.'); return; }
    if (!enabled()) { text('dl-load-status', 'Allow downloads above to connect the signed-in Humble tab.'); return; }
    const result = await request('discover', { mode, purchaseIds: mode === 'selected' ? ids : null, expectedAccount: account() });
    text('dl-load-status', result.marked ? plural(result.marked, 'purchase') + ' queued for checking.' : 'No purchases need this check.');
    await refresh();
  }
  async function refresh(sessions = false) {
    if (polling) { refreshRequested ||= sessions; return; }
    polling = true;
    try {
      status = await request('state', { summaryOnly: view !== 'activity', page: queuePage, queueStates: queueStates() });
      text('dl-permission', enabled() ? 'Downloads enabled.' : 'Downloads are disabled.');
      $('dl-enable').hidden = enabled(); $('dl-disable').hidden = !enabled();
      $('dl-permission-help').hidden = enabled();
      text('dl-provider', status.syncBusy ? reason['library-sync'] : status.providerTabs ? '' : reason['provider-unavailable']);
      text('dl-migration', status.migration?.state === 'done' ? '' : 'Updating saved download records. Existing records are kept until the update is verified.');
      const d = status.discovery, counts = d?.counts, signature = JSON.stringify([status.activeAccount, counts, d?.finishedAt]);
      $('dl-account-confirmation').hidden = !status.activeAccount || ![status.blocked?.reason, d?.paused?.reason].includes('account-unavailable');
      if (!inventory || status.activeAccount !== account() ||
          (inventoryDigest !== signature && (!counts?.pending || Date.now() - lastInventoryRead > 15000))) {
        inventoryDigest = signature;
        await loadInventory();
      }
      if (counts && (d.startedAt || counts.pending || d.paused)) {
        const found = inventory?.purchases.reduce((sum, p) => sum + p.verifiedFiles, 0) ?? 0;
        text('dl-load-status', n(counts.complete + counts.partial) + ' checked · ' + n(counts.pending) + ' remaining · ' + plural(found, 'file') + ' listed · ' +
          n(counts.failed + counts.partial) + ' unresolved.' + (d.paused ? ' ' + (reason[d.paused.reason] ?? 'Checking paused.') : ''));
      }
      if (view === 'library' && $('dl-download-filter').value) {
        const signature = JSON.stringify([account(), status.counts]);
        if (activitySignature !== signature) {
          activitySignature = signature;
          await loadPurchaseActivity();
        }
      }
      if (view === 'activity') {
        renderQueue();
        const activityShape = JSON.stringify([status.activeAccount, status.counts, status.heldSessions]);
        if (sessions || activityShape !== lastActivityShape) {
          lastActivityShape = activityShape;
          await renderSessions();
        }
      }
      planSummary();
    } finally {
      polling = false;
      if (refreshRequested) {
        refreshRequested = false;
        refresh(true).catch(error);
      }
    }
  }
  async function showView(next) {
    view = next;
    for (const b of document.querySelectorAll('[data-view]')) {
      b.setAttribute('aria-pressed', String(b.dataset.view === next));
      $(b.getAttribute('aria-controls')).hidden = b.dataset.view !== next;
    }
    if (next === 'preferences') schedulePreview();
    if (next === 'completed') await loadHistory(true);
    if (next === 'activity') await refresh(true);
  }

  for (const id of ['dl-media', 'dl-history-media']) $(id).append(option('', 'All types'), ...Object.entries(types).map(([value, label]) => option(value, label)));
  document.addEventListener('pointerdown', () => { libraryFocusKey = null; });
  document.addEventListener('focusin', () => { libraryFocusKey = null; });
  $('dl-org-layout').append(...Object.entries(P.LAYOUTS).map(([value, label]) => option(value, label)));
  $('dl-format-preferences').append(...Object.entries(D.DEFAULT_POLICY.preferences).map(([kind, defaults]) => make('label', {},
    types[kind] + ' (first choice first, separated by commas)', make('input', { id: 'dl-format-' + kind, type: 'text', maxLength: 120, value: defaults.map(x => x.toUpperCase()).join(', ') }))));
  for (const b of document.querySelectorAll('[data-view]')) b.addEventListener('click', () => showView(b.dataset.view).catch(error));
  for (const id of ['dl-search', 'dl-media', 'dl-availability', 'dl-sort']) $(id).addEventListener('input', () => { libraryPage = 0; renderLibrary(); });
  $('dl-download-filter').addEventListener('input', () => {
    libraryPage = 0;
    loadPurchaseActivity().catch(error);
  });
  for (const id of ['dl-history-search', 'dl-history-media', 'dl-history-format', 'dl-history-date', 'dl-history-discrepancy', 'dl-history-evidence']) $(id).addEventListener('input', () => {
    clearTimeout(historyTimer);
    historyTimer = setTimeout(() => loadHistory(true).catch(error), 150);
  });
  $('dl-enable').addEventListener('click', async () => {
    const granted = await chrome.permissions.request({ permissions: ['downloads'] }).catch(() => false);
    if (granted) await chrome.storage.local.set({ hclDownloadsExperimental: true });
    else text('dl-message', 'Permission declined. Your library is still available.');
    await refresh(true).catch(error);
  });
  click('dl-disable', async () => {
    await chrome.storage.local.set({ hclDownloadsExperimental: false });
    await chrome.permissions.remove({ permissions: ['downloads'] });
    await refresh(true);
  });
  click('dl-open-humble', () => chrome.tabs.create({ url: 'https://www.humblebundle.com/home/library' }));
  click('dl-confirm-account', async () => {
    await request('confirm-provider-account', {expectedAccount: account(), confirmed: true});
    text('dl-message', 'Account confirmation saved. Resume the file check, or retry the waiting download.');
  });
  click('dl-forget-account', async () => {
    await request('confirm-provider-account', {expectedAccount: account(), confirmed: false});
    text('dl-message', 'Account confirmation cleared for this saved library.');
  });
  click('dl-select-page', () => selectRows(filtered().slice(libraryPage * 12, (libraryPage + 1) * 12)));
  click('dl-select-filtered', () => selectRows(filtered()));
  click('dl-select-all', () => selectRows((inventory?.purchases ?? []).map(p => ({ p, items: p.items }))));
  click('dl-clear-selection', () => { selected.clear(); overrides.clear(); invalidate(); selectionStatus(); renderLibrary(); schedulePreview(); });
  click('dl-load', () => discover('selected'));
  click('dl-discover-new', () => discover('new'));
  click('dl-discover-scope-check', () => discover($('dl-discover-scope').value));
  for (const b of document.querySelectorAll('[data-discover]')) b.addEventListener('click', () => discover(b.dataset.discover).catch(error));
  for (const action of ['pause', 'resume', 'cancel']) click('dl-discover-' + action, async () => {
    await request('discovery-command', { action, expectedAccount: account() });
    await refresh();
  });
  $('dl-org-preset').addEventListener('input', () => {
    if ($('dl-org-preset').value !== 'custom') showOrganization(P.normalizeOrganization({ preset: $('dl-org-preset').value, root: $('dl-org-root').value }));
    invalidate(); schedulePreview();
  });
  for (const id of Object.values(fields).concat('dl-org-root', 'dl-org-strip')) $(id).addEventListener('input', () => {
    $('dl-org-preset').value = 'custom'; invalidate(); schedulePreview();
  });
  for (const id of ['dl-mode', 'dl-supplemental', 'dl-redownload', ...Object.keys(D.DEFAULT_POLICY.preferences).map(x => 'dl-format-' + x)]) $(id).addEventListener('input', invalidate);
  click('dl-org-save', async () => {
    await request('policy-set', { organization: organization(), formats: formats(), expectedAccount: account() });
    text('dl-message', 'Download preferences saved.');
  });
  click('dl-plan', buildPlan);
  click('dl-start', start);
  click('dl-pause-all', () => command('pause-all'));
  click('dl-resume-all', () => command('resume-all'));
  click('dl-safety-reset', () => { if (confirm('Continue after reviewing your browser’s downloads?')) return command('reset-safety-stop'); });
  $('dl-queue-filter').addEventListener('change', () => { queuePage = 0; refresh().catch(error); });
  click('dl-cancel-selected', async () => {
    if (!confirm('Cancel the selected unfinished transfers?')) return;
    const ids = [...pending];
    pending.clear();
    $('dl-cancel-selected').disabled = true;
    await command('cancel', ids);
  });
  click('dl-report', async () => {
    if (!enabled()) { text('dl-report-status', 'Allow downloads to save a report.'); return; }
    const { report, fileName } = await request('diagnostics');
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
    try {
      await chrome.downloads.download({ url, filename: fileName, conflictAction: 'uniquify', saveAs: false });
      text('dl-report-status', 'Saved to the browser download directory.');
    } finally { setTimeout(() => URL.revokeObjectURL(url), 60000); }
  });
  showOrganization(shown);
  let inventoryTimer;
  chrome.storage.onChanged?.addListener((changes, namespace) => {
    if (namespace === 'local' && (changes.humbleAccountId || changes.libraryEntitlements || changes.humbleProfileLabel)) {
      if (changes.humbleAccountId) { generation++; invalidate(); }
      clearTimeout(inventoryTimer);
      inventoryTimer = setTimeout(() => loadInventory().catch(error), changes.humbleAccountId ? 0 : 300);
    }
  });
  globalThis.HumbleDownloadManager = Object.freeze({
    request, account, showView, enabled: () => enabled(),
    // Plans an incremental backup for the whole eligible library (or the current selection).
    async planIncremental(options, { wholeLibrary = true } = {}) {
      if (wholeLibrary) { selected.clear(); overrides.clear(); for (const p of inventory?.purchases ?? []) choose(p, p.items, true); }
      invalidate(); incremental = options; selectionStatus(); renderLibrary();
      await showView('library');
      await buildPlan();
      $('dl-plan-heading').scrollIntoView({ block: 'start' });
    }
  });
  refresh().catch(error);
  setInterval(() => { if (!document.hidden) refresh().catch(error); }, 3000);
})();
