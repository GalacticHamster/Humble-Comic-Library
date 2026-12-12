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
    input.setAttribute('aria-label', label);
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
    'provider-unavailable': 'Reload your signed-in Humble Library tab, then check the connection again. If it is still not found, open Humble Library in a new tab.',
    'library-sync': 'Waiting for the Humble Library sync to finish. Downloads will continue automatically.',
    signin: 'Sign in to Humble in your existing Library tab, then check again.', account: 'Switch the Humble tab to the account associated with this saved library, then check again.',
    'account-unavailable': 'Humble did not identify the account. Confirm the signed-in account if it matches this saved library.',
    incompatible: 'Humble’s file information could not be read. Reload the Humble Library tab, then check again. If it persists, save a compatibility report in Preferences.',
    'download-action-unavailable': 'Humble did not provide a usable download action. File information may already be saved. Retry getting links, or save a compatibility report in Preferences if it keeps happening.',
    'validation-disarmed': 'This guarded preview allows review of cached plans. Live Humble requests and transfers are disabled.',
    'rate-limited': 'Humble asked for fewer requests. Work will continue after a pause.',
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
  let view = 'library', status, inventory, libraryPage = 0, plan, revision = 0, generation = 0, preparing = null;
  let initialized = false, inventoryDigest = '', polling = false, refreshRequested = false, starting = false, inventoryRequest = 0, lastInventoryRead = 0;
  let activityPurchases = null, activityRequest = 0, activitySignature = '';
  const selected = new Map(), overrides = new Map(), picked = new Set(), open = new Set(), nestedPages = new Map(), cachedFiles = new Map();
  const account = () => inventory?.accountId ?? null;
  const keyOf = (purchase, item) => purchase + '/' + item;
  const selection = () => [...selected.entries()].filter(([, ids]) => ids.size);
  const enabled = () => status?.permission && status.experimental;
  const optedIn = () => status?.experimental === true;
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
    startIssue = '';
    if (!keepIncremental) { incremental = null; $('dl-include-duplicates').checked = false; }
    text('dl-plan-summary', '');
    text('dl-plan-advice', '');
    $('dl-duplicate-review').hidden = true;
    $('dl-duplicate-review').open = false;
    $('dl-duplicate-list').replaceChildren();
    plan = null;
    picked.clear();
    $('dl-start').disabled = true;
    $('dl-plan-list').replaceChildren();
    $('dl-unresolved-box').hidden = true;
    planAction();
  }
  function selectionStatus() {
    const list = selection();
    text('dl-selection', plural(list.reduce((sum, [, ids]) => sum + ids.size, 0), 'title') + ' selected in ' + plural(list.length, 'purchase') + '.');
    if (!plan) planAction();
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
      if (row.open) fill().catch(error);
    }, 'title/' + key, !item.admitted);
    const row = disclosure(item.title, key, files, fill);
    async function fill() {
      if (!item.admitted || !p.detailsLoadedAt) {
        files.textContent = item.admitted ? 'Select this title and prepare a plan to list its files.' : 'No verified direct-download entitlement for this title.';
        return;
      }
      if (!cachedFiles.has(key)) cachedFiles.set(key, request('files', { purchaseId: p.purchaseId, itemId: item.itemId, expectedAccount: scope })
        .catch(err => { cachedFiles.delete(key); throw err; }));
      const rows = await cachedFiles.get(key);
      if (!row.open || !row.isConnected || scope !== account()) return;
      if (!rows.length) { files.textContent = 'No verified files are listed for this title. If the purchase is unresolved, check it again.'; return; }
      const preferred = new Set(D.chooseForItem(rows.filter(f => f.expectedSize !== 0), D.policyOf(formats())).chosen.map(f => f.fileKey));
      const selectedFiles = () => overrides.get(key) ?? (selected.get(p.purchaseId)?.has(item.itemId) ? preferred : new Set());
      pageList(files, 'files/' + key, rows, 12, f => checkbox(f.fileName + ' · ' + bytes(f.expectedSize) + (f.stale ? ' · Earlier information' : ''),
        selectedFiles().has(f.fileKey), checked => {
          const set = new Set(selectedFiles());
          if (checked) set.add(f.fileKey); else set.delete(f.fileKey);
          if (set.size) { overrides.set(key, set); choose(p, [item], true); } else choose(p, [item], false);
          box.firstChild.checked = set.size > 0;
          updatePurchase(); invalidate(); selectionStatus();
        }, 'file/' + f.fileKey, f.expectedSize === 0));
      files.prepend(make('p', { className: 'dl-muted', textContent: 'Checked files are included for this title. Change them here to override your format preferences, then prepare a plan to review completed files and other exclusions.' }));
    }
    return make('div', { className: 'dl-select-row' }, box, row);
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
      return make('div', { className: 'dl-select-row' }, box, details);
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
      preparing = null;
      libraryFocusKey = null;
      selected.clear(); overrides.clear(); open.clear(); nestedPages.clear(); pending.clear(); queueRows.clear();
      $('dl-queue').replaceChildren(); $('dl-sessions').replaceChildren(); $('dl-history').replaceChildren();
      libraryPage = queuePage = 0;
      queueGroup = null;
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
          else text('dl-plan-summary', 'Prepare a plan to check files for this selection.');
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
  const priorities = Object.fromEntries(Object.entries(D.DEFAULT_POLICY.preferences).map(([kind, defaults]) => [kind, [...defaults]]));
  let savedFormats = D.DEFAULT_POLICY, formatModes = {};
  function renderPriorities(kind) {
    const list = priorities[kind], host = $('dl-format-' + kind);
    retain(host, () => host.replaceChildren(...list.map((format, index) => {
      const change = (label, position, command) => {
        const move = button(label, () => { command(); invalidate(); renderPriorities(kind); }, kind + '/' + format + '/' + label);
        move.setAttribute('aria-label', label + ' ' + format.toUpperCase());
        move.disabled = position;
        return move;
      };
      const swap = other => { [list[index], list[other]] = [list[other], list[index]]; };
      return make('li', {}, make('strong', { textContent: format.toUpperCase() }),
        change('Up', index === 0, () => swap(index - 1)), change('Down', index === list.length - 1, () => swap(index + 1)),
        change('Remove', false, () => list.splice(index, 1)));
    })));
  }
  const formats = () => ({
    mode: savedFormats.mode, keepAllPreferred: savedFormats.keepAllPreferred, selectedFormats: savedFormats.selectedFormats,
    formatModes, duplicatePurchases: $('dl-include-duplicates').checked ? 'separate' : $('dl-duplicate-policy').value,
    supplemental: $('dl-supplemental').checked, redownload: $('dl-redownload').checked,
    preferences: Object.fromEntries(Object.entries(priorities).map(([kind, list]) => [kind, [...list]]))
  });
  async function loadPolicy() {
    const gen = generation, policy = await request('policy');
    if (gen !== generation) return;
    showOrganization(policy.organization);
    $('dl-org-preset').value = 'custom';
    savedFormats = D.policyOf(policy.formats);
    formatModes = { ...savedFormats.formatModes };
    $('dl-duplicate-policy').value = savedFormats.duplicatePurchases;
    $('dl-supplemental').checked = policy.formats.supplemental !== false;
    for (const [kind, defaults] of Object.entries(D.DEFAULT_POLICY.preferences)) {
      priorities[kind] = [...(policy.formats.preferences?.[kind] ?? defaults)];
      const mode = formatModes[kind] ?? (savedFormats.keepAllPreferred.includes(kind) && savedFormats.mode === 'preferred' ? 'selected' : savedFormats.mode);
      $('dl-format-mode-' + kind).value = mode;
      $('dl-format-rules-' + kind).hidden = mode === 'all';
      if (!formatModes[kind] && savedFormats.mode === 'selected') priorities[kind] = [...savedFormats.selectedFormats];
      renderPriorities(kind);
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
  let resolveStart, startIssue = '';
  function recoveryAction(code, preparation = false) {
    if (code === 'account-unavailable') return ['Confirm same Humble account', async () => {
      if (!confirm('Confirm the signed-in Humble account matches this saved library?')) return;
      await request('confirm-provider-account', {expectedAccount: account(), confirmed: true});
      await retryDownloadBlock(code, preparation);
    }];
    if (code === 'disk-full') return ['Continue after freeing space', () => {
      if (confirm('Have you freed enough space in the browser download folder?')) return retryDownloadBlock(code);
    }];
    if (code === 'download-action-unavailable') return ['Retry getting download links', () => retryDownloadBlock(code)];
    if (['provider-unavailable', 'signin', 'account', 'incompatible'].includes(code)) {
      if (code === 'provider-unavailable' && connectionFailed && !status?.providerTabs) return newTabAction;
      return ['Check Humble connection and retry', () => retryDownloadBlock(code, preparation)];
    }
    return null;
  }
  // A reloaded tab can still be unreachable (its page script was orphaned by an extension reload):
  // after a failed check, offer a fresh tab, which always connects.
  let connectionFailed = false;
  const newTabAction = ['Open Humble Library in a new tab', () => openHumble()];
  async function checkHumbleTab() {
    const found = await request('check-humble-tab');
    if (!found.ready) { connectionFailed = true; planAction(); throw Error(reason['provider-unavailable']); }
    connectionFailed = false;
    startIssue = '';
    await refresh(true);
  }
  async function retryDownloadBlock(code, preparation = false) {
    try { await request('retry-download-block', { expectedAccount: account(), reason: code, preparation }); }
    catch (e) { if (code === 'provider-unavailable') { connectionFailed = true; planAction(); } throw e; }
    connectionFailed = false;
    startIssue = '';
    await refresh(true);
  }
  const checkSafety = () => {
    if (confirm('Continue after reviewing your browser’s downloads?')) return command('reset-safety-stop');
  };
  function planAction() {
    const rows = picked.size;
    let message = '', action = null;
    if (preparing) {
      const d = status?.discovery, problem = d?.paused?.reason;
      message = problem ? (reason[problem] ?? 'File checking paused.')
        : (preparing.started && d?.counts.pending && !d.running ? 'Waiting for the next file check. ' : 'Checking file information for your selection. ') +
          plural(Math.min(preparing.total, d?.counts.pending || preparing.total), 'purchase') + ' left.';
      action = recoveryAction(problem, true);
    } else if (!selection().length) message = 'Select a title or purchase, then prepare a plan.';
    else if (!optedIn()) {
      message = 'Enable the Download Manager beta to prepare and start downloads.';
      action = ['Enable Download Manager', enableManager];
    } else if (!plan) message = 'Prepare a plan to review the files and download destination.';
    else if (!rows) {
      const queued = plan.response.entries.filter(r => r.status === 'already-queued' || r.status === 'queued').length;
      const completed = plan.response.entries.filter(r => r.status === 'completed-before').length;
      if (queued || completed) {
        message = [queued ? plural(queued, 'file') + (queued === 1 ? ' is' : ' are') + ' already queued.' : '',
          completed ? plural(completed, 'file') + (completed === 1 ? ' was' : ' were') + ' downloaded before.' : '',
          queued && status?.blocked ? 'The download queue is blocked. ' + (reason[status.blocked.reason] ?? 'Review it in Activity.') : ''].filter(Boolean).join(' ');
        action = queued ? ['Manage queued downloads', () => showView('activity')] : ['View download history', () => showView('completed')];
      } else message = 'No files selected to download. Check the plan for unavailable files or select a file.';
    }
    else if (status?.migration?.state !== 'done') message = 'Wait for saved download records to finish updating.';
    else if (status?.syncBusy) message = reason['library-sync'];
    else if (status?.validationDisarmed) message = reason['validation-disarmed'];
    else if (status?.safetyStop) {
      message = 'Downloads stopped after unexpected transfer activity. Review the browser’s downloads before continuing.';
      action = ['Continue after checking', checkSafety];
    } else if (status?.blocked) {
      message = reason[status.blocked.reason] ?? 'Downloads need attention before this plan can start.';
      action = recoveryAction(status.blocked.reason);
    } else if (status?.cooldownUntil > Date.now()) message = reason['rate-limited'];
    else if (!status?.providerTabs) {
      message = reason['provider-unavailable'];
      action = ['Check Humble connection', checkHumbleTab];
    }
    if (preparing && !status?.providerTabs && !action) action = ['Check Humble connection', checkHumbleTab];
    if (startIssue === reason['provider-unavailable'] && !status?.providerTabs) action = ['Check Humble connection', checkHumbleTab];
    if (status?.providerTabs) connectionFailed = false;
    else if (connectionFailed && action?.[1] === checkHumbleTab) action = newTabAction;
    text('dl-start-status', startIssue || message || (starting ? 'Plan accepted. Starting…' : status.paused ? 'Start runs this plan only. Earlier work stays paused or held.' :
      status.permission ? 'Ready to start.' : 'Your browser will ask for permission when you start.'));
    $('dl-start').disabled = starting || Boolean(message);
    $('dl-plan').classList.toggle('secondary', !$('dl-start').disabled);
    $('dl-plan').disabled = Boolean(preparing);
    $('dl-prepare-cancel').hidden = !preparing?.started;
    $('dl-prepare-resume').hidden = !preparing?.started || status?.discovery?.paused?.reason !== 'paused-by-request';
    resolveStart = action?.[1];
    $('dl-resolve-start').hidden = !action;
    if (action) text('dl-resolve-start', action[0]);
  }
  async function openHumble() {
    if (!await request('focus-humble-tab')) await chrome.tabs.create({ url: 'https://www.humblebundle.com/home/library' });
  }
  async function enableManager() {
    await chrome.storage.local.set({ hclDownloadsExperimental: true });
    await refresh(true);
  }
  async function preparePlan() {
    if (preparing || !selection().length || !optedIn()) { planAction(); return; }
    const ids = new Set(selection().map(([id]) => id));
    const missing = inventory.purchases.filter(p => ids.has(p.purchaseId) && !p.detailsLoadedAt && p.detailsStatus !== 'failed').map(p => p.purchaseId);
    startIssue = '';
    if (!missing.length) return buildPlan();
    if (!status.providerTabs || status.syncBusy || status.validationDisarmed) {
      startIssue = status.syncBusy ? reason['library-sync'] : reason['provider-unavailable'];
      if (status.validationDisarmed) startIssue = reason['validation-disarmed'];
      planAction();
      return;
    }
    const job = { account: account(), revision, total: missing.length, started: false };
    preparing = job;
    planAction();
    try {
      const result = await request('discover', { mode: 'prepare', purchaseIds: missing, expectedAccount: job.account });
      if (preparing !== job || account() !== job.account) return;
      if (result.busy) {
        preparing = null;
        startIssue = 'Another file check is in progress. Let it finish, or use Advanced file checks to pause or cancel it.';
        planAction();
        return;
      }
      job.started = result.marked > 0;
      if (!job.started) { preparing = null; return buildPlan(); }
      await refresh();
    } catch (e) {
      if (preparing !== job) return;
      preparing = null;
      startIssue = e.message;
      planAction();
    }
  }
  async function preparationProgress() {
    if (!preparing?.started) return;
    const job = preparing;
    if (status.activeAccount !== job.account) { preparing = null; return; }
    if (status.discovery?.counts.pending || status.discovery?.running) return;
    preparing = null;
    if (job.revision === revision) {
      await buildPlan();
      if (plan && view === 'library' && [document.body, $('dl-plan')].includes(document.activeElement)) {
        $('dl-plan-heading').focus();
      }
    }
    else startIssue = 'File check finished. Prepare a new plan for the current selection.';
  }
  async function buildPlan() {
    const list = selection(), gen = generation, current = ++revision;
    if (!list.length) { text('dl-plan-summary', 'Select at least one title or purchase.'); return; }
    const payload = { ...(incremental ? { incremental } : {}), purchaseIds: list.map(([id]) => id), itemIds: [...new Set(list.flatMap(([, ids]) => [...ids]))],
      keepPurchaseIds: list.filter(([id, items]) => [...items].some(item => overrides.has(keyOf(id, item)))).map(([id]) => id),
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
    satisfied: 'Already in the backup', differs: 'Present, but different from Humble’s listing', 'accepted-copy': 'Kept by you (select to download another copy)', 'equivalent-present': 'Identical content already in the backup under another purchase', 'equivalent-downloaded': 'Identical content already downloaded for another purchase', 'satisfied-imported': 'Recorded in imported history', 'failed-before': 'Previously unsuccessful', queued: 'Already queued' };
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
    const badPaths = response.excluded.filter(row => row.reason === 'no-path').length;
    const missingFormats = response.notes.filter(note => note.note === 'no-selected-format').length;
    text('dl-plan-advice', [
      badPaths ? plural(badPaths, 'file') + ' could not fit the destination path. Try a shorter folder name or a flatter layout.' : '',
      missingFormats ? plural(missingFormats, 'title') + ' had none of the selected formats. Choose another format in Preferences or select an individual file.' : ''
    ].filter(Boolean).join(' '));
    for (const summary of $('dl-plan-list').querySelectorAll('[data-purchase-plan]')) {
      const group = plan.groups.get(summary.dataset.purchasePlan);
      const included = group.filter(row => picked.has(row.fileKey));
      const folder = group[0].target.split('/').slice(0, -1).join('/');
      const otherFolders = group.some(row => !row.target.startsWith(folder + '/') || row.target.slice(folder.length + 1).includes('/'));
      summary.textContent = (group[0].purchaseTitle ?? 'Humble purchase') + ' · ' + plural(included.length, 'file') + ' selected · ' +
        sizeText(included) + ' · ' + folder + (otherFolders ? ' and other folders' : '') +
        (group.every(row => row.status === 'identical-bundle-copy') ? ' · Identical copy skipped' : '');
    }
    planAction();
  }
  function currentOrganization() {
    return [plan.response.organization.root, P.LAYOUTS[plan.response.organization.layout]].join(' · ');
  }
  function renderDuplicateReview(duplicates) {
    const review = $('dl-duplicate-review');
    review.hidden = !duplicates.length;
    review.open = false;
    const purchase = value => {
      const showDate = value.purchasedAt || value.relatedOrderDate;
      const date = showDate ? new Date(showDate) : null;
      const formatted = date && Number.isFinite(date.getTime()) ? date.toLocaleDateString(undefined, {
        dateStyle: 'medium', timeZone: showDate.endsWith('T00:00:00.000Z') ? 'UTC' : undefined
      }) : '';
      const evidence = value.purchasedAt ? 'Purchased ' : 'Associated historical order ';
      return value.title + ' · Copy ' + n(value.copy) + (formatted ? ' · ' + evidence + formatted : ' · Purchase date unknown');
    };
    const coverage = { plan: 'Included in this plan', 'verified-backup': 'Verified in the checked backup', 'recorded-downloads': 'Matching downloads already recorded' };
    text('dl-duplicate-summary', plural(duplicates.length, 'identical bundle copy', 'identical bundle copies') +
      ' skipped · ' + bytes(duplicates.reduce((total, row) => total + row.bytes, 0)) + ' estimated savings');
    $('dl-duplicate-list').replaceChildren(...duplicates.map(row => make('li', {},
      make('strong', {textContent: 'Skipped: ' + purchase(row.skipped)}),
      make('div', {textContent: 'Kept: ' + purchase(row.retained) + ' · ' + coverage[row.coverage]}),
      make('div', {className: 'dl-muted', textContent: plural(row.matchedFiles, 'matching file') +
        (row.matchedNonDownloads ? ' · ' + plural(row.matchedNonDownloads, 'matching entry', 'matching entries') + ' with no direct download' : '') +
        ' · ' + plural(row.files, 'file') + ' skipped · ' + bytes(row.bytes) + ' estimated savings'}),
      make('div', {className: 'dl-muted', textContent: Object.entries({'MD5': row.checksums.md5, 'SHA-1': row.checksums.sha1})
        .filter(([, count]) => count).map(([algorithm, count]) => algorithm + ' matched on ' + plural(count, 'file')).join(' · ')})
    )));
  }
  function renderPlan() {
    const groups = new Map();
    for (const row of plan.response.entries) {
      if (!groups.has(row.purchaseId)) groups.set(row.purchaseId, []);
      groups.get(row.purchaseId).push(row);
    }
    plan.groups = groups;
    renderDuplicateReview(plan.response.duplicatePurchases ?? []);
    const renderFile = r => {
      const note = r.status === 'identical-bundle-copy' ? 'Identical bundle copy skipped' : categoryNames[r.status];
      return make('div', { className: 'dl-row' }, checkbox(r.itemTitle + ' · ' + r.fileName, picked.has(r.fileKey), on => {
        if (on) picked.add(r.fileKey); else picked.delete(r.fileKey);
        planSummary();
      }, 'plan/' + r.fileKey, !r.selectable), make('p', { className: 'dl-path', textContent: r.target }),
      make('small', { textContent: r.format.toUpperCase() + ' · ' + bytes(r.expectedSize) + (r.supplemental ? ' · Supplement' : '') +
        (r.stale ? ' · Earlier file information' : '') + (note ? ' · ' + note : r.include ? '' : ' · Optional file') }));
    };
    $('dl-plan-list').replaceChildren(...[...groups].map(([id, rows]) => {
      const summary = make('summary');
      summary.dataset.purchasePlan = id;
      const content = make('div', { className: 'dl-children' });
      const group = make('details', { className: 'dl-row', open: groups.size <= 3 && plan.response.entries.length <= 32 }, summary, content);
      let drawn = 0;
      const more = button('Show more files', append);
      function append() {
        more.remove();
        content.append(...rows.slice(drawn, drawn + 40).map(renderFile));
        drawn += 40;
        if (drawn < rows.length) content.append(more);
      }
      if (group.open) append();
      group.addEventListener('toggle', () => { if (group.open && !drawn) append(); });
      return group;
    }));
    planSummary();
  }
  async function start() {
    if (starting || !plan || $('dl-start').disabled) return;
    const current = plan, rows = chosenRows();
    const large = rows.length > 25 || rows.reduce((sum, r) => sum + (r.expectedSize ?? 0), 0) > 5 * 1024 ** 3;
    if (large && !confirm('Start ' + plural(rows.length, 'file') + ' (' + sizeText(rows) + ')? Check the browser’s download directory and free space.')) return;
    starting = true;
    startIssue = '';
    planAction();
    try {
      if (!status.permission && !await chrome.permissions.request({ permissions: ['downloads'] })) {
        startIssue = 'Download permission was declined. Select Start selected downloads to try again.';
        return;
      }
      if (plan !== current || account() !== current.payload.expectedAccount) return;
      const result = await request('enqueue', { ...current.payload, stamp: current.response.stamp, fileKeys: rows.map(r => r.fileKey),
        confirmedLarge: large, label: plural(rows.length, 'file'), startNewPlan: true });
      invalidate();
      text('dl-plan-summary', '');
      text('dl-message', 'Plan accepted: ' + plural(result.added, 'file') + ' queued.');
      startAck = { at: Date.now(), added: result.added };
      showStartup();
      await showView('activity');
    } catch (e) { startIssue = e.message; }
    finally { starting = false; await refresh(true).catch(error); }
  }

  const stateNames = { queued: 'Waiting', signing: 'Getting download link', starting: 'Starting', downloading: 'Downloading', paused: 'Paused',
    'retry-wait': 'Waiting to retry', review: 'Needs review', completed: 'Completed', failed: 'Failed', cancelled: 'Cancelled', 'needs-signin': 'Sign-in needed', unresolved: 'Unavailable' };
  const groups = { open: ['queued', 'signing', 'starting', 'downloading', 'paused', 'retry-wait'], problems: ['review', 'failed', 'needs-signin', 'unresolved'], finished: ['completed', 'cancelled'] };
  const queueRows = new Map(), pending = new Set(), sampled = new Map();
  let queuePage = 0, queueGroup = null, historyIndex = 0, historyCursor = [null], historyTimer, historyRequest = 0;
  const queueStates = () => groups[$('dl-queue-filter').value];
  function reviewGroup(s) {
    queueGroup = {id: s.id, name: s.purchaseTitle ?? s.label ?? 'Download group'};
    queuePage = 0;
    $('dl-queue-filter').value = 'problems';
    text('dl-queue-group-name', 'Showing transfers for ' + queueGroup.name);
    $('dl-queue-group').hidden = false;
    $('dl-queue-group').focus();
    return refresh();
  }
  async function command(action, ids) {
    await request('command', { action, ids, expectedAccount: account() });
    await refresh(true);
  }
  let activityGroups = new Map();
  // What the Activity view says while work is starting or waiting: acknowledged at once, then taken
  // from the engine's real state (see LibraryDownloads.activitySummary).
  let startAck = null;
  function showStartup() {
    const s = status && D.activitySummary(status, Date.now()), fresh = startAck && Date.now() - startAck.at < 20000;
    const line = s ? s.text : fresh && !status?.blocked && !status?.safetyStop && !status?.counts?.downloading ?
      'Plan accepted: ' + plural(startAck.added, 'file') + ' queued. Starting…' : '';
    text('dl-startup', line);
    $('dl-startup').hidden = !line;
    for (const [id, row] of queueRows) { const item = status?.items?.find(i => i.id === id); if (item) row.wait.textContent = D.waitDetail(item, Date.now()); }
  }
  setInterval(() => { if (view === 'activity' && !document.hidden) showStartup(); }, 1000);
  function groupActivity(s) {
    const c = s.counts, value = key => c[key] ?? 0;
    const active = value('downloading') + value('signing') + value('starting');
    const pending = value('queued') + value('retry-wait');
    const held = s.status === 'held', paused = !held && status.paused && !s.startWhilePaused;
    const block = held || paused ? null : status.safetyStop ? 'safety-stop' : status.blocked?.reason;
    const blocked = block && block !== 'library-sync' ? pending : 0;
    const delayed = !blocked && !held && !paused && (block === 'library-sync' || status.cooldownUntil > Date.now())
      ? pending : !blocked && !held && !paused ? value('retry-wait') : 0;
    const waiting = pending - blocked - delayed;
    return { active, pending, held, paused, block, blocked, delayed, waiting: held || paused ? 0 : waiting, filePaused: value('paused'),
      downloaded: s.downloadedForReview, unconfirmed: value('review') - s.downloadedForReview,
      failed: value('failed') + value('unresolved'), signIn: value('needs-signin'), reviewable: value('review') + value('failed') + value('unresolved') + value('needs-signin') };
  }
  const attentionCounts = a => [a.downloaded ? n(a.downloaded) + ' downloaded, awaiting review' : '',
    a.unconfirmed ? n(a.unconfirmed) + ' with unconfirmed download status' : '', a.failed ? n(a.failed) + ' could not be downloaded' : '',
    a.blocked + a.signIn ? n(a.blocked + a.signIn) + ' blocked' : ''].filter(Boolean);
  async function renderSessions() {
    const scope = account(), rows = await request('sessions');
    if (scope !== account() || view !== 'activity') return;
    const hasWork = s => Boolean(s.open || s.counts.failed || s.counts.unresolved);
    const list = rows.filter(s => hasWork(s) || s.counts.completed)
      .sort((a, b) => Number(hasWork(b)) - Number(hasWork(a)) || Number(b.status === 'held') - Number(a.status === 'held') || b.createdAt.localeCompare(a.createdAt));
    activityGroups = new Map(list.map(s => [s.id, groupActivity(s)]));
    pageList($('dl-sessions'), 'sessions', list, 15, s => {
      const run = async action => {
        if (action === 'release' && !confirm('Release this group of ' + plural(s.open, 'unfinished file') + '? Review any uncertain transfers separately.')) return;
        if (action === 'cancel' && !confirm('Cancel unfinished files in this group? Completed files stay on disk.')) return;
        await request('session-command', { sessionId: s.id, action, expectedAccount: scope });
        await refresh(true);
      };
      const a = activityGroups.get(s.id), recovery = a.blocked || s.counts['needs-signin'] || a.block === 'disk-full' && s.counts.failed ? recoveryAction(a.block) : null;
      const groupStatus = a.held ? 'Held group. ' + (reason[s.held?.reason] ?? 'Review before releasing.') :
        !s.open ? a.failed ? 'Finished with unsuccessful transfers' : 'Finished' : a.blocked || a.block && s.counts['needs-signin'] ? 'Blocked. ' + (reason[a.block] ?? 'Review the download safety stop.') :
          a.paused && a.pending ? 'Scheduling paused for this group.' : a.delayed ?
            (a.block === 'library-sync' ? reason['library-sync'] : status.cooldownUntil > Date.now() ? reason['rate-limited'] : 'Will retry automatically.') :
            a.active ? 'In progress' : a.waiting ? 'Ready to start' : a.filePaused ? 'Files paused individually' : 'Needs review';
      const counts = [n(s.counts.completed) + ' completed of ' + n(s.planned), n(a.active) + ' active',
        a.waiting ? n(a.waiting) + ' ready' : '', a.delayed ? n(a.delayed) + ' waiting for retry' : '',
        a.held && a.pending ? n(a.pending) + ' held' : a.paused && a.pending && !a.blocked ? n(a.pending) + ' waiting while scheduling is paused' : '',
        a.filePaused ? n(a.filePaused) + ' files paused' : '', s.counts.cancelled ? n(s.counts.cancelled) + ' cancelled' : ''].filter(Boolean);
      const attention = attentionCounts(a);
      return make('article', { className: 'dl-row' }, make('strong', { textContent: (s.purchaseTitle ?? s.label ?? 'Download group') + ' · ' + locale(s.createdAt) }),
        make('p', { textContent: groupStatus }),
        make('p', { textContent: counts.join(' · ') + '. ' + bytes(s.bytesComplete) +
          ' completed, ' + bytes(s.bytesRemaining) + ' known for unfinished files' + (s.unknownRemaining ? ' plus ' + plural(s.unknownRemaining, 'file') + ' of unknown size' : '') + '.' }),
        attention.length ? make('p', {className: 'dl-warning', textContent: attention.join(' · ') + '.'}) : '',
        make('div', { className: 'dl-item-actions' }, a.reviewable ? button('View files needing attention', () => reviewGroup(s), 'review/' + s.id) : '',
          recovery ? button(...recovery) : '', s.open ? button(s.status === 'held' ? 'Review and release group' : 'Hold new transfers',
          () => run(s.status === 'held' ? 'release' : 'hold'), 'group/' + s.id) : '', s.open ? button('Cancel unfinished files', () => run('cancel'), 'cancel/' + s.id) : ''));
    });
    if (!list.length) $('dl-sessions').textContent = 'No download groups to show.';
    const pendingPaused = [...activityGroups.values()].some(a => a.paused && a.pending);
    $('dl-resume-all').hidden = !pendingPaused;
    $('dl-pause-all').hidden = ![...activityGroups.values()].some(a => a.active || a.waiting || a.delayed);
  }
  function queueRow(item, displayedState) {
    const actions = make('div', { className: 'dl-item-actions' });
    const action = (label, op, confirmation) => actions.append(button(label, () => {
      if (!confirmation || confirm(confirmation)) return command(op, [item.id]);
    }, item.id + '/' + op));
    if (['downloading', 'queued', 'retry-wait'].includes(item.state)) action('Pause', 'pause');
    if (item.state === 'paused') action('Resume', 'resume');
    if (['failed', 'unresolved', 'cancelled'].includes(item.state) || item.state === 'needs-signin' && !status.blocked) action('Retry this file', 'retry', 'Try this file again? This authorizes a new set of attempts.');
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
    const progress = make('p', { className: 'dl-muted' }), bar = make('progress', { hidden: true }), wait = make('p', { className: 'dl-muted' });
    bar.setAttribute('aria-label', 'Download progress for ' + item.itemTitle);
    return { progress, bar, wait, node: make('article', { className: 'dl-row' },
      make('strong', { textContent: item.itemTitle }), make('p', { textContent: item.purchaseTitle ?? '' }),
      make('p', { className: 'dl-path', textContent: item.target }),
      make('p', { textContent: (displayedState ?? 'Waiting') + ' · ' + (item.format ?? '').toUpperCase() + ' · ' + bytes(item.expectedSize) }),
      make('p', { textContent: reason[item.review?.reason ?? item.error] ?? (item.error && ['failed', 'unresolved'].includes(item.state) ? 'The browser or Humble could not finish this transfer.' : '') }),
      progress, bar, wait, actions) };
  }
  let lastActivityShape = '';
  function renderQueue() {
    const c = status.counts, items = status.items;
    const totals = [...activityGroups.values()], groupTotal = name => totals.reduce((sum, a) => sum + a[name], 0);
    text('dl-queue-status', [
      n(c.signing + c.starting + c.downloading) + ' active',
      groupTotal('waiting') ? n(groupTotal('waiting')) + ' ready' : '', groupTotal('delayed') ? n(groupTotal('delayed')) + ' waiting for retry' : '',
      c.paused ? plural(c.paused, 'file') + ' paused' : '',
      status.heldSessions ? plural(status.heldSessions, 'group') + ' held' : '',
      n(c.completed) + ' completed', ...attentionCounts(Object.fromEntries(['downloaded', 'unconfirmed', 'failed', 'blocked', 'signIn'].map(k => [k, groupTotal(k)])))
    ].filter(Boolean).join(' · ') + '.' +
      (totals.some(a => a.paused && a.pending) ? ' Previously authorized groups are paused. You can still start a newly reviewed plan.' : '') +
      (groupTotal('blocked') && status.blocked ? ' ' + (reason[status.blocked.reason] ?? '') : ''));
    $('dl-safety').hidden = $('dl-safety-reset').hidden = !status.safetyStop;
    showStartup();
    text('dl-safety', status.safetyStop ? 'Downloads stopped as a precaution after unexpected transfer activity. Check your browser downloads before continuing.' : '');
    const host = $('dl-queue'), now = performance.now(), nodes = [];
    for (const item of items) {
      const group = activityGroups.get(item.sessionId);
      const displayedState = item.state === 'queued' || item.state === 'retry-wait' ? group?.held ? 'Held in group' :
        group?.paused ? 'Scheduling paused' : group?.blocked ? 'Blocked' : stateNames[item.state] :
        item.state === 'review' && item.review?.reason === 'size-mismatch' ? 'Downloaded · Needs review' : stateNames[item.state];
      const signature = JSON.stringify([item.state, displayedState, item.target, item.review, item.error]);
      let row = queueRows.get(item.id);
      if (!row || row.signature !== signature) {
        row = { signature, ...queueRow(item, displayedState) };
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
    const total = status.visibleCount ?? queueStates().reduce((sum, state) => sum + c[state], 0);
    if (!total && queueGroup) nodes.push(make('p', {className: 'dl-muted', textContent: 'No transfers in this group match the current filter.'}));
    const visible = new Set(items.map(i => i.id));
    for (const id of queueRows.keys()) if (!visible.has(id)) { queueRows.delete(id); sampled.delete(id); }
    if (nodes.length !== host.childElementCount || nodes.some((node, index) => node !== host.children[index])) retain(host, () => host.replaceChildren(...nodes));
    if (queuePage > 0 && queuePage * 40 >= total) { queuePage = Math.max(0, Math.ceil(total / 40) - 1); refreshRequested = true; }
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
    if (!optedIn()) { text('dl-load-status', 'Enable the Download Manager beta to check files.'); return; }
    const result = await request('discover', { mode, purchaseIds: mode === 'selected' ? ids : null, expectedAccount: account() });
    text('dl-load-status', result.marked ? plural(result.marked, 'purchase') + ' queued for checking.' : 'No purchases need this check.');
    await refresh();
  }
  async function refresh(sessions = false) {
    if (polling) { refreshRequested ||= sessions; return; }
    polling = true;
    try {
      const group = queueGroup?.id;
      status = await request('state', { summaryOnly: view !== 'activity', page: queuePage, queueStates: queueStates(), sessionId: group });
      if (group !== queueGroup?.id) { refreshRequested = true; return; }
      $('dl-queue-group').hidden = !queueGroup;
      $('dl-setup').hidden = optedIn(); $('dl-disable').hidden = !optedIn();
      const providerNotice = optedIn() ? (status.syncBusy ? reason['library-sync'] : status.providerTabs ? '' : reason['provider-unavailable']) : '';
      text('dl-provider', providerNotice);
      $('dl-provider').hidden = !providerNotice;
      const migrating = status.migration?.state !== 'done';
      text('dl-migration', migrating ? 'Updating saved download records. Existing records are kept until the update is verified.' : '');
      $('dl-migration').hidden = !migrating;
      const d = status.discovery, counts = d?.counts, signature = JSON.stringify([status.activeAccount, counts, d?.finishedAt]);
      $('dl-account-confirmation').hidden = !status.activeAccount || ![status.blocked?.reason, d?.paused?.reason].includes('account-unavailable');
      if (!inventory || status.activeAccount !== account() ||
          (inventoryDigest !== signature && (!counts?.pending || Date.now() - lastInventoryRead > 15000))) {
        inventoryDigest = signature;
        await loadInventory();
      }
      await preparationProgress();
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
        const activityShape = JSON.stringify([status.activeAccount, status.counts, status.heldSessions, status.paused, status.blocked, status.safetyStop, status.cooldownUntil]);
        if (sessions || activityShape !== lastActivityShape) {
          lastActivityShape = activityShape;
          await renderSessions();
        }
        renderQueue();
      }
      if (plan) planSummary(); else planAction();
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
    if (next === 'library') renderLibrary();
    if (next === 'completed') await loadHistory(true);
    if (next === 'activity') await refresh(true);
  }

  for (const id of ['dl-media', 'dl-history-media']) $(id).append(option('', 'All types'), ...Object.entries(types).map(([value, label]) => option(value, label)));
  document.addEventListener('pointerdown', () => { libraryFocusKey = null; });
  document.addEventListener('focusin', () => { libraryFocusKey = null; });
  $('dl-org-layout').append(...Object.entries(P.LAYOUTS).map(([value, label]) => option(value, label)));
  for (const kind of Object.keys(priorities)) {
    const mode = make('select', { id: 'dl-format-mode-' + kind }, option('preferred', 'Highest available preferred format'),
      option('selected', 'All selected formats'), option('all', 'All available formats'));
    mode.addEventListener('change', () => {
      formatModes[kind] = mode.value;
      $('dl-format-rules-' + kind).hidden = mode.value === 'all';
      invalidate();
    });
    const picker = make('select', { id: 'dl-add-format-' + kind }, option('', 'Choose a format'),
      ...[...D.EDITIONS[kind]].map(format => option(format, format.toUpperCase())), option('custom', 'Other format'));
    const custom = make('input', { type: 'text', maxLength: 12, hidden: true, placeholder: 'File extension' });
    picker.setAttribute('aria-label', 'Add format for ' + types[kind]);
    custom.setAttribute('aria-label', 'Other file extension for ' + types[kind]);
    picker.addEventListener('change', () => { custom.hidden = picker.value !== 'custom'; });
    const feedback = make('span', { role: 'status' });
    const add = button('Add format', () => {
      const value = (picker.value === 'custom' ? custom.value : picker.value).trim().toLowerCase();
      if (!/^[a-z0-9]{1,12}$/u.test(value)) { feedback.textContent = 'Choose a format or enter its file extension.'; return; }
      if (priorities[kind].includes(value)) { feedback.textContent = value.toUpperCase() + ' is already in the list.'; return; }
      priorities[kind].push(value);
      picker.value = ''; custom.hidden = true; custom.value = '';
      feedback.textContent = 'Added ' + value.toUpperCase() + '.';
      invalidate(); renderPriorities(kind);
    });
    $('dl-format-preferences').append(make('fieldset', {},
      make('legend', { textContent: kind === 'comic' ? 'Comics and manga' : types[kind] }),
      make('label', {}, 'Format selection ', mode),
      make('div', { id: 'dl-format-rules-' + kind }, make('ol', { id: 'dl-format-' + kind, className: 'dl-format-order' }),
        make('div', { className: 'dl-item-actions' }, picker, custom, add), feedback)));
    renderPriorities(kind);
  }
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
  click('dl-enable', enableManager);
  click('dl-disable', async () => {
    await chrome.storage.local.set({ hclDownloadsExperimental: false });
    await chrome.permissions.remove({ permissions: ['downloads'] });
    await refresh(true);
  });
  let deleting = false;
  click('dl-delete-data', async () => {
    if (!confirm('Clear all locally saved Download Manager data for all accounts in this browser? This clears the queue, file details, preferences, download records, and backup folder checks. Downloaded files, browser history and saved Humble purchases will be kept.')) return;
    const button = $('dl-delete-data');
    deleting = true;
    button.disabled = true;
    text('dl-delete-status', 'Clearing Download Manager data…');
    try { await request('delete-data', { confirmed: true }); location.reload(); }
    catch (e) { text('dl-delete-status', e.message); }
    finally { deleting = false; button.disabled = false; }
  });
  click('dl-open-humble', openHumble);
  click('dl-resolve-start', async () => {
    try { await resolveStart?.(); }
    catch (e) { startIssue = e.message; planAction(); }
  });
  click('dl-prepare-cancel', async () => {
    if (!preparing?.started) return;
    const expectedAccount = preparing.account;
    preparing = null;
    await request('discovery-command', {action: 'cancel', expectedAccount});
    startIssue = 'File check cancelled. Prepare a new plan to continue.';
    await refresh();
  });
  click('dl-prepare-resume', async () => {
    if (preparing?.started) await request('discovery-command', {action: 'resume', expectedAccount: preparing.account});
    await refresh();
  });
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
  for (const id of ['dl-supplemental', 'dl-redownload', 'dl-duplicate-policy', 'dl-include-duplicates']) $(id).addEventListener('input', () => invalidate(true));
  click('dl-org-save', async () => {
    await request('policy-set', { organization: organization(), formats: { ...formats(), duplicatePurchases: $('dl-duplicate-policy').value }, expectedAccount: account() });
    text('dl-message', 'Download preferences saved.');
  });
  click('dl-plan', async () => {
    await preparePlan();
    if (plan) $('dl-plan-heading').focus();
  });
  $('dl-start').addEventListener('click', () => { start().catch(error); });
  click('dl-pause-all', () => command('pause-all'));
  click('dl-resume-all', () => command('resume-all'));
  click('dl-safety-reset', checkSafety);
  $('dl-queue-filter').addEventListener('change', () => { queuePage = 0; refresh().catch(error); });
  click('dl-clear-queue-group', () => { queueGroup = null; queuePage = 0; $('dl-queue-filter').focus(); return refresh(); });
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
    if (namespace === 'local' && changes.hclDownloadDataClearedAt) { if (!deleting) location.reload(); return; }
    if (namespace === 'local' && (changes.humbleAccountId || changes.libraryEntitlements || changes.humbleProfileLabel)) {
      if (changes.humbleAccountId) { generation++; preparing = null; invalidate(); }
      clearTimeout(inventoryTimer);
      inventoryTimer = setTimeout(() => loadInventory().catch(error), changes.humbleAccountId ? 0 : 300);
    }
  });
  globalThis.HumbleDownloadManager = Object.freeze({
    request, account, showView, enabled: () => enabled(),
    async prepareNewBackup() {
      selected.clear(); overrides.clear();
      selectRows((inventory?.purchases ?? []).map(p => ({p, items: p.items})));
      await showView('library');
      await preparePlan();
    },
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
