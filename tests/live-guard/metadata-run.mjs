// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
// Driver for a metadata-only live validation run in a dedicated Chrome profile: no download may
// start, no signed link may be requested. It holds the browser through a debugging pipe, runs the
// independent limits (core.mjs, session.mjs) for the whole session, and carries out one command at a
// time from a control directory. A person signs in to the provider by hand in the visible window;
// the driver never reads sign-in pages, cookies or credentials. It drives only the extension's own
// Library panel and Download Manager, and writes aggregate counts, never titles or identifiers.
//
//   node tests/live-guard/metadata-run.mjs <config.json>
// config: { profile, extension, downloads, control, evidence, stopFile, packageZip, packageSha256,
//           packageDigest, budgets: { authentication, ownership, metadata }, phaseMinutes }
// Commands: write <control>/cmd-<n>.json ({ op, ...args }); the result appears as res-<n>.json.
// Use "idle" between guarded operations to retain the pipe and authenticated Chrome window.
// Use "reload-extension" from idle to load revised code into the running browser.
// "close" shuts down the browser and is reserved for explicit browser-shutdown validation.
import {readFile, writeFile, readdir, mkdir, rename} from 'node:fs/promises';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {setTimeout as pause} from 'node:timers/promises';
import {validatePolicy, createGuard} from './core.mjs';
import {openSession, enforce, diskSnapshot, LIST} from './session.mjs';

const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
const {profile, extension, downloads, control, evidence, stopFile} = config;
await mkdir(control, {recursive: true}); await mkdir(evidence, {recursive: true}); await mkdir(downloads, {recursive: true});
const logFile = join(evidence, 'driver.log');
const log = m => { const line = new Date().toISOString() + ' ' + m; console.log(line); fs.appendFileSync(logFile, line + '\n'); };
const same = (a, b) => a.replace(/\\/gu, '/').toLowerCase() === b.replace(/\\/gu, '/').toLowerCase();
// Paths kept in evidence: provider identifiers in purchase routes are replaced.
const scrub = p => String(p ?? '').replace(/\/home\/library\/[^/?#"\\]+/gu, '/home/library/:id');

// ------------------------------------------------------------------ preflight
if (same(downloads, join(homedir(), 'Downloads')) || !/HB-validation-6/iu.test(downloads)) throw Error('Refusing: the download directory must be the dedicated validation directory.');
if (!/HB-validation-6/iu.test(profile)) throw Error('Refusing: the profile must be the dedicated validation profile.');
const zipHash = createHash('sha256').update(await readFile(config.packageZip)).digest('hex').toUpperCase();
if (zipHash !== config.packageSha256) throw Error('Package hash mismatch: ' + zipHash);
const list = (d, base = '') => fs.readdirSync(d, {withFileTypes: true}).flatMap(e => e.isDirectory() ? list(join(d, e.name), base + e.name + '/') : [base + e.name]);
const files = list(extension).sort();
const digest = createHash('sha256').update(files.map(f => f + '\0' + createHash('sha256').update(fs.readFileSync(join(extension, f))).digest('hex')).join('\n')).digest('hex');
if (digest !== config.packageDigest) throw Error('Extracted package differs from the verified package: ' + digest);
// The profile downloads to the dedicated directory without asking, and saves no passwords.
const prefsPath = join(profile, 'Default', 'Preferences');
if (!fs.existsSync(prefsPath)) {
  await mkdir(join(profile, 'Default'), {recursive: true});
  await writeFile(prefsPath, JSON.stringify({download: {default_directory: downloads, prompt_for_download: false, directory_upgrade: true}, credentials_enable_service: false, profile: {password_manager_enabled: false}, autofill: {profile_enabled: false, credit_card_enabled: false}}));
  log('created profile preferences');
}
const prefs = JSON.parse(await readFile(prefsPath, 'utf8'));
log('preflight: package ' + zipHash + ', extracted digest ok, download directory ' + (prefs.download?.default_directory === downloads ? 'dedicated' : 'MISMATCH') + ', prompt ' + prefs.download?.prompt_for_download);

// ------------------------------------------------------------------ session and limits
const policy = validatePolicy({maxStarts: 0, maxDistinctFiles: 0, maxTotalBytes: 0, maxFileBytes: 0, maxElapsedMs: 24 * 3600000, maxConcurrent: 0, maxRetriesPerFile: 0, maxRequestsPerMinute: 90, stallMs: 3600000,
  destinations: [downloads], files: [], providerHosts: ['www.humblebundle.com'], blockedHosts: ['humble.com'], countUnrelated: true, stopOnRestart: false,
  automated: {budget: config.budgets.authentication, minSpacingMs: 950, maxInFlight: 1, maxServerErrors: 3, stopStatuses: [401, 403, 429, 503]}});
if (!policy.ok) throw Error(policy.errors.join(' '));
if (config.upgradeOnly && !config.headless) throw Error('Use reload-extension in the running Chrome controller for live validation.');
fs.writeFileSync(join(evidence, 'policy.json'), JSON.stringify(policy.policy, null, 2));
const guard = createGuard(policy.policy);
// config.args: only for a synthetic dry run (provider hosts mapped to a local server).
const session = await openSession({browser: 'chrome', profile, extension, downloads, headless: config.headless === true, log, args: config.args ?? []});
log('browser open; extension ' + session.extensionId);
// After the package files were replaced in place: Chrome keeps the installed background worker's cached
// scripts on a relaunch, and loading the same path again re-registers it with the new files (persisting
// to the next launch). This mode does only that, with the limits observing, then closes the browser.
if (config.upgradeOnly === true) {
  const guardOnly = createGuard(policy.policy);
  let closingUpgrade = false;
  const watch = enforce(session, guardOnly, {destinations: [downloads], revoke: false, traffic: true, log, until: async () => closingUpgrade});
  await pause(1500); await session.driver.send('Extensions.loadUnpacked', {path: extension}); log('extension loaded again from its path');
  await pause(4000); closingUpgrade = true; const s = await watch;
  log('upgrade launch: starts ' + s.starts + ', violations ' + s.violations.length);
  await session.close(); process.exit(s.starts || s.violations.length ? 1 : 0);
}
const ext = (expression, options) => session.observerEval(expression, options);
const msg = (op, payload = {}) => ext(`chrome.runtime.sendMessage(${JSON.stringify({type: 'HCL_DL', op, ...payload})}).then(r => r && r.ok ? { ok: true, result: r.result } : { ok: false, error: r ? r.error : 'no reply' })`);
let phase = {name: 'pre-authentication', startedAt: Date.now(), budget: config.budgets.authentication}, stopped = null, operation = null;
guard.phase(phase.name, phase.budget);
const accounting = {byPhase: {}};
const tally = n => {
  if (n.kind !== 'request') return;
  let host = '?'; try { host = new URL(n.url).hostname; } catch {}
  const a = accounting.byPhase[phase.name] ??= {automated: {}, automatedPaths: {}, page: {}, pageOther: 0, signing: 0};
  if (n.signing) a.signing++;
  if (host !== 'www.humblebundle.com') { a.pageOther++; return; }
  const kind = n.automated ? 'automated' : 'page', key = n.automated ? (n.script ?? '(unknown)') + (n.hop ? ' (redirect hop)' : '') : n.method;
  a[kind][key] = (a[kind][key] ?? 0) + 1;
  if (n.automated) { const p = n.method + ' ' + scrub(new URL(n.url).pathname).replace(/\/_next\/static\/chunks\/.*/u, '/_next/static/chunks/*'); a.automatedPaths[p] = (a.automatedPaths[p] ?? 0) + 1; }
};

// The Humble tab: the most recent page on the provider host.
const humbleTab = async () => { const t = (await session.targets()).filter(x => x.type === 'page' && x.url.startsWith('https://www.humblebundle.com/')); return t.length ? {...t.at(-1), session: await session.pageSession(t.at(-1).targetId)} : null; };
const panelEval = async expression => { const tab = await humbleTab(); if (!tab) throw Error('No Humble tab.'); return session.pageEval(tab.session, expression, {userGesture: true}); };
// The extension's Library panel: its own status line and Scan details (counts and states only).
const PANEL = `(() => { const p = document.querySelector('#hcl-library-sync'); if (!p) return null;
  const b = a => { const x = p.querySelector('[data-action="' + a + '"]'); return x ? !x.hidden : false; };
  return { status: p.querySelector('output')?.textContent ?? '', facts: [...p.querySelectorAll('.hcl-sync-facts li')].map(li => li.textContent), confirmVisible: !p.querySelector('.hcl-sync-confirm')?.hidden,
    account: p.querySelector('.hcl-sync-account')?.hidden ? null : p.querySelector('.hcl-sync-account')?.textContent ?? null, buttons: Object.fromEntries(['full', 'refresh', 'dates', 'pause', 'resume', 'cancel'].map(a => [a, b(a)])) }; })()`;
const panel = () => panelEval(PANEL);

// Aggregates of the extension's saved Library state for the active account (no identifiers).
const ACCOUNT = `(async () => {
  const s = await chrome.storage.local.get({ humbleAccountId: null, libraryEntitlements: { version: 1, scopes: [] } });
  const scopes = s.libraryEntitlements?.scopes ?? [], scope = scopes.find(x => x.localAccountId !== null && x.localAccountId === s.humbleAccountId) ?? null;
  const digest = async v => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v))), b => b.toString(16).padStart(2, '0')).join('').slice(0, 12);
  if (!scope) return { bound: false, scopes: scopes.length, activeAccount: Boolean(s.humbleAccountId) };
  const tally = (list, key) => list.reduce((m, r) => { const k = String(key(r)); m[k] = (m[k] ?? 0) + 1; return m; }, {});
  const obs = scope.observations, cp = scope.sync;
  const parents = new Set(obs.map(r => r.parentId)), drm = obs.filter(r => r.namespace === 'download_drm_free'), drmParents = new Set(drm.filter(r => r.purchaseStatus === 'purchased').map(r => r.parentId));
  const keys = new Set(obs.map(r => r.namespace + '|' + r.nativeId));
  return { bound: true, scopes: scopes.length, scopeDigest: await digest(scope.principalId + '|' + scope.userId), observations: obs.length, uniqueIdentities: keys.size,
    byNamespace: tally(obs, r => r.namespace), byStatus: tally(obs, r => r.purchaseStatus), byMedia: tally(obs.filter(r => r.purchaseStatus === 'purchased'), r => r.mediaType ?? 'unknown'),
    parents: parents.size, drmFreeRows: drm.length, drmFreePurchasedParents: drmParents.size, excludedByReason: tally(obs.filter(r => r.purchaseStatus !== 'purchased'), r => r.purchaseStatus),
    sync: cp ? { mode: cp.mode, status: cp.status, reason: cp.reason ?? null, coverage: cp.coverage, pageSize: cp.pageSize, nextPage: cp.nextPage, targetPages: cp.targetPages, reportedPages: cp.reportedPages, reportedTotal: cp.reportedTotal,
      pagesRead: cp.pagesRead, batches: cp.batches, added: cp.added, refreshed: cp.refreshed, unresolved: cp.unresolved, conflicts: cp.conflicts, duplicates: cp.duplicates, uncertainty: cp.uncertainty ?? [], startedAt: cp.startedAt, updatedAt: cp.updatedAt } : null,
    orders: scope.orders ? { lines: Object.keys(scope.orders.lines ?? {}).length, resumable: Boolean(scope.orders.resume) } : null };
})()`;

// Read-only aggregates from the download database (opened without an upgrade).
const DB = `(async () => {
  const db = await new Promise((ok, no) => { const r = indexedDB.open('hcl-downloads-humble'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); r.onupgradeneeded = () => { r.transaction.abort(); no(Error('no database')); }; });
  const all = store => new Promise((ok, no) => { const r = db.transaction(store, 'readonly').objectStore(store).getAll(); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
  const out = {}; for (const s of db.objectStoreNames) out[s] = (await all(s)).length;
  const sessions = await all('sessions'), queue = await all('queue'), control = await all('control'), attempts = await all('attempts');
  db.close();
  return { counts: out, sessionStatuses: sessions.map(s => s.status), queueStates: queue.map(q => q.state), attempts: attempts.length, controlKeys: control.map(c => String(c.key).replace(/:.*/u, ':…')) };
})()`;

async function hbState() {
  const st = await msg('state', {summaryOnly: true});
  const db = await ext(DB).catch(e => ({error: e.message}));
  const native = await ext(LIST).catch(() => null);
  if (!st.ok) return {error: st.error, db, nativeDownloads: native?.length ?? null};
  const r = st.result;
  return {enabled: r.enabled, permission: r.permission, experimental: r.experimental, paused: r.paused, blocked: r.blocked, safetyStop: r.safetyStop, heldSessions: r.heldSessions, counts: r.counts, providerTabs: r.providerTabs,
    migration: r.migration, discovery: r.discovery, syncBusy: r.syncBusy, activeAccount: Boolean(r.activeAccount), db, nativeDownloads: native?.length ?? null};
}

// ------------------------------------------------------------------ stop handling
async function haltOperations(reason) {
  log('HALT: ' + reason);
  // Each step is attempted; none depends on the others.
  try { const p = await panel().catch(() => null); if (p?.buttons.pause) { await panelEval(`document.querySelector('#hcl-library-sync [data-action="pause"]').click(), true`); log('sync pause clicked'); } } catch (e) { log('sync pause failed: ' + e.message); }
  try { const r = await msg('discovery-command', {action: 'pause'}); log('discovery pause: ' + (r.ok ? 'ok' : r.error)); } catch (e) { log('discovery pause failed: ' + e.message); }
  try { const r = await msg('command', {action: 'pause-all'}); log('pause all: ' + (r.ok ? 'ok' : r.error)); } catch (e) { log('pause all failed: ' + e.message); }
}

// ------------------------------------------------------------------ commands
const OPS = {
  async status() { return {phase, stopped, operation, guard: summary(), accounting, hb: await hbState(), panel: await panel().catch(() => null), tabs: (await session.targets()).filter(t => t.type === 'page').map(t => { try { const u = new URL(t.url); return u.protocol === 'chrome-extension:' ? 'extension:' + u.pathname : u.host + (u.host === 'www.humblebundle.com' ? scrub(u.pathname) : ''); } catch { return '?'; } }), initiators: session.initiators}; },
  // Which background code runs: the 6B.1 build reports purchase date sources in its inventory.
  async 'code-check'() {
    const r = await msg('inventory'), sources = {};
    if (r.ok) for (const p of r.result.purchases) sources[p.dateSource ?? 'none'] = (sources[p.dateSource ?? 'none'] ?? 0) + 1;
    const page = await ext(`({ sizeMatching: String(LibraryDownloadBackup.match).includes('bySize'), sharedContent: String(LibraryDownloadBackup.resolve).includes('content-confirmed-shared') })`);
    return { reachable: r.ok, reportsDateSource: r.ok ? Object.hasOwn(r.result.purchases[0] ?? {}, 'dateSource') : null, dateSources: sources, ...page };
  },
  async manifest() { return ext(`(() => { const m = chrome.runtime.getManifest(); return { name: m.name, version: m.version, version_name: m.version_name, permissions: m.permissions, optional: m.optional_permissions ?? null, hosts: m.host_permissions ?? null, id: chrome.runtime.id }; })()`); },
  async storageKeys() { return ext(`chrome.storage.local.get(null).then(v => Object.fromEntries(Object.entries(v).map(([k, x]) => [k, Array.isArray(x) ? 'array:' + x.length : x === null ? 'null' : typeof x])))`); },
  async 'pause-all'() { await ext(`document.getElementById('dl-pause-all').click(), true`, {userGesture: true}); await pause(1500); return hbState(); },
  async 'open-signin'() { const t = await session.openPage('https://www.humblebundle.com/login?goto=%2Fhome%2Flibrary'); return {opened: true, target: t.targetId}; },
  async phase({name, budget}) { phase = {name, startedAt: Date.now(), budget}; guard.phase(name, budget); return phase; },
  async account() { return ext(ACCOUNT); },
  async panel() { return panel(); },
  // The extension's Library panel: confirm the account (first sync only) and start a full sync.
  async 'sync-full'() {
    if (stopped) throw Error('Stopped: ' + stopped);
    const p = await panel(); if (!p) throw Error('The Library panel is not on the Humble tab.');
    if (!p.buttons.full) throw Error('Sync full Library is not available: ' + JSON.stringify(p.buttons));
    phase = {name: 'ownership-sync', startedAt: Date.now(), budget: config.budgets.ownership}; guard.phase(phase.name, phase.budget); operation = 'ownership-sync';
    await panelEval(`(() => { const p = document.querySelector('#hcl-library-sync'), c = p.querySelector('.hcl-sync-confirm input'); if (c && !p.querySelector('.hcl-sync-confirm').hidden && !c.checked) c.click(); p.querySelector('[data-action="full"]').click(); return true; })()`);
    await pause(2000); return panel();
  },
  async 'sync-pause'() { await panelEval(`document.querySelector('#hcl-library-sync [data-action="pause"]').click(), true`); await pause(1500); return panel(); },
  async 'enable-downloads'() { await ext(`(() => { const b = document.getElementById('dl-enable'); if (b.hidden || b.disabled) return false; b.click(); return true; })()`, {userGesture: true}); await pause(2000); return hbState(); },
  async inventory() {
    const r = await msg('inventory'); if (!r.ok) throw Error(r.error);
    const inv = r.result, tally = (list, key) => list.reduce((m, x) => { for (const k of [].concat(key(x))) m[k] = (m[k] ?? 0) + 1; return m; }, {});
    const downloadable = inv.purchases.filter(p => p.items.some(i => i.admitted));
    return {bound: inv.bound, purchases: inv.purchases.length, downloadablePurchases: downloadable.length, items: inv.purchases.reduce((n, p) => n + p.items.length, 0), admittedItems: inv.purchases.reduce((n, p) => n + p.items.filter(i => i.admitted).length, 0),
      notAdmittedItems: inv.purchases.reduce((n, p) => n + p.items.filter(i => !i.admitted).length, 0), dated: inv.purchases.filter(p => p.purchasedAt).length, byContentType: tally(downloadable, p => p.contentTypes),
      byDetailsStatus: tally(inv.purchases, p => p.detailsStatus ?? 'unread'), verifiedFiles: inv.purchases.reduce((n, p) => n + p.verifiedFiles, 0)};
  },
  // Pilot candidates: verified purchases covering several content types, one each, preferring
  // multi-item purchases. Returned by position only; the identifiers stay in the driver.
  async 'pilot-select'({count = 5}) {
    const r = await msg('inventory'); if (!r.ok) throw Error(r.error);
    const eligible = r.result.purchases.filter(p => p.items.some(i => i.admitted) && !p.detailsLoadedAt);
    const chosen = [], larger = (a, b) => b.items.length - a.items.length;
    for (const kind of ['comic', 'book', 'audiobook', 'software', 'game', 'video']) {
      const p = eligible.filter(x => !chosen.includes(x) && x.contentTypes.includes(kind)).sort(larger)[0];
      if (p && chosen.length < count) chosen.push(p);
    }
    for (const p of eligible.filter(x => !chosen.includes(x)).sort(larger)) if (chosen.length < count) chosen.push(p);
    pilot = chosen.map(p => p.purchaseId);
    return chosen.map((p, i) => ({pilot: i + 1, contentTypes: p.contentTypes, items: p.items.length, admitted: p.items.filter(x => x.admitted).length, dated: Boolean(p.purchasedAt)}));
  },
  async discover({mode, pilotOnly = false}) {
    if (stopped) throw Error('Stopped: ' + stopped);
    if (!phase.name.startsWith('metadata')) throw Error('Set the metadata phase first.');
    const account = (await msg('inventory')).result?.accountId;
    const r = await msg('discover', pilotOnly ? {mode: 'selected', purchaseIds: pilot, expectedAccount: account} : {mode, expectedAccount: account});
    operation = 'metadata'; return r;
  },
  async 'discovery-command'({action}) { return msg('discovery-command', {action}); },
  async 'discovery-status'() { const s = await msg('state', {summaryOnly: true}); return s.ok ? s.result.discovery : s; },
  // Results for the pilot purchases, by position: resolutions and file facts as counts.
  async 'pilot-results'() { return ext(QUALITY(pilot)); },
  async quality() { return ext(QUALITY(null)); },
  async paths({preset = 'reference-compatible', root = 'Humble Library', samples = 8}) { return pathReport({preset, root, samples}); },
  async 'restart-background'() { const before = session.restarts; await session.stopBackground(); for (let n = 0; n < 60 && session.restarts === before; n++) await pause(200); await pause(1000); return {restartsObserved: session.restarts - before, after: await hbState()}; },
  async 'reload-manager'() { const t = (await session.targets()).find(x => x.type === 'page' && x.url.startsWith(`chrome-extension://${session.extensionId}/downloads.html`)); const s = await session.pageSession(t.targetId); await session.driver.send('Page.reload', {}, s); for (let n = 0; n < 100; n++) { if (await ext('document.readyState === "complete" && Boolean(chrome.runtime?.id)').catch(() => false)) break; await pause(100); } await pause(1500); return {reloaded: true, after: await hbState()}; },
  async 'reload-humble'() { const tab = await humbleTab(); await session.driver.send('Page.reload', {}, tab.session); await pause(5000); return panel().catch(e => ({error: e.message})); },
  async screenshot({what, name}) {
    const tab = what === 'panel' ? await humbleTab() : {session: await session.pageSession((await session.targets()).find(x => x.type === 'page' && x.url.startsWith(`chrome-extension://${session.extensionId}/downloads.html`)).targetId)};
    let clip;
    if (what === 'panel') { const r = await session.pageEval(tab.session, `(() => { const p = document.querySelector('#hcl-library-sync'); p.scrollIntoView(); const b = p.getBoundingClientRect(); return { x: b.x, y: b.y + window.scrollY, width: b.width, height: b.height }; })()`); clip = {...r, scale: 1}; }
    const shot = await session.driver.send('Page.captureScreenshot', {format: 'png', ...(clip ? {clip, captureBeyondViewport: true} : {})}, tab.session);
    const file = join(evidence, 'screenshots', name + '.png'); await mkdir(join(evidence, 'screenshots'), {recursive: true}); await writeFile(file, Buffer.from(shot.data, 'base64')); return {file};
  },
  async eval({expression}) { return ext(expression); },
  // Adds historical order records (purchases and their titles) from an HB library backup through the
  // extension's own restore, after checking that the backup's Humble account is the bound one. Only
  // those records are restored: its Library observations, reminders, wishlist and settings are left out.
  async 'restore-history'({path}) {
    const backup = JSON.parse(await readFile(path, 'utf8')), scope = backup.libraryEntitlements?.scopes?.find(s => String(s.localAccountId).toLowerCase() === String(backup.accountId).toLowerCase());
    if (!scope) throw Error('The backup has no Humble account scope to compare.');
    const options = await session.openPage(`chrome-extension://${session.extensionId}/options.html`);
    for (let n = 0; n < 100 && !await session.pageEval(options.session, 'Boolean(globalThis.HumbleComicLibrary?.storageRequest)').catch(() => false); n++) await pause(100);
    const minimal = {version: backup.version, exportedAt: backup.exportedAt, items: backup.items, purchases: backup.purchases};
    const result = await session.pageEval(options.session, `(async () => {
      const digest = async v => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v))), b => b.toString(16).padStart(2, '0')).join('');
      const s = await chrome.storage.local.get({ humbleAccountId: null, libraryEntitlements: { version: 1, scopes: [] }, libraryItems: [], purchaseSummaries: [] });
      const bound = s.libraryEntitlements.scopes.find(x => x.localAccountId === s.humbleAccountId);
      if (!bound || await digest(bound.principalId + '|' + bound.userId) !== ${JSON.stringify(createHash('sha256').update(scope.principalId + '|' + scope.userId).digest('hex'))}) return { refused: 'another Humble account' };
      const backup = { ...${JSON.stringify(minimal)}, accountId: s.humbleAccountId };
      HumbleComicLibrary.restoreBackupState(backup);
      const before = { items: s.libraryItems.length, purchases: s.purchaseSummaries.length, observations: bound.observations.length };
      const r = await HumbleComicLibrary.storageRequest('restore', backup);
      const after = await chrome.storage.local.get({ libraryItems: [], purchaseSummaries: [], libraryEntitlements: { scopes: [] }, humbleAccountId: null, profileArchives: [] });
      return { before, after: { items: after.libraryItems.length, purchases: after.purchaseSummaries.length, observations: after.libraryEntitlements.scopes.find(x => x.localAccountId === after.humbleAccountId)?.observations.length ?? null, sameAccount: after.humbleAccountId === s.humbleAccountId, archives: after.profileArchives.length }, restore: r };
    })()`);
    await session.driver.send('Target.closeTarget', {targetId: options.targetId}).catch(() => {});
    return result;
  },
  // The Backup view, ready for the person to choose a folder: Quick level, a new location.
  // existing: select the saved location whose name starts with label instead of a new one.
  // level: quick | uncertain | full | force.
  async 'backup-prepare'({label = 'Backup drive', level: wanted = 'quick', existing = false}) {
    if (!['quick', 'uncertain', 'full', 'force'].includes(wanted)) throw Error('Unknown level.');
    return ext(`(async () => { document.querySelector('[data-view="backup"]').click(); await new Promise(r => setTimeout(r, 1500));
      const level = document.getElementById('dl-backup-level'); level.value = ${JSON.stringify(wanted)}; level.dispatchEvent(new Event('change', { bubbles: true }));
      const loc = document.getElementById('dl-backup-location'), label = ${JSON.stringify(label)};
      const option = ${existing === true} ? [...loc.options].find(o => o.textContent.startsWith(label)) : null;
      if (${existing === true} && !option) return { error: 'no saved location of that name' };
      loc.value = option ? option.value : '__new'; loc.dispatchEvent(new Event('change', { bubbles: true }));
      if (!option) document.getElementById('dl-backup-label').value = label;
      return { level: level.value, location: option ? 'existing' : 'new', again: !document.getElementById('dl-backup-again').hidden }; })()`);
  },
  // The review of a check, as counts (no file or folder names except recognized-folder date shapes).
  async 'backup-review'() { return ext(REVIEW); },
  // Read-only: the account's provider file records (name, size, published checksums, content type,
  // purchase and item titles) written to the evidence directory for local backup analysis. Kept
  // out of version control: it lists a personal library.
  async 'backup-expected-files'({file = 'expected-files.json'}) {
    const rows = await ext(`(async () => {
      const db = await LibraryDownloadStore.indexedDB(indexedDB, 'hcl-downloads-humble'), { humbleAccountId: account } = await chrome.storage.local.get({ humbleAccountId: null });
      return db.tx(['files'], 'readonly', async t => (await t.query('files', { prefix: [account] })).map(f => [f.fileKey, f.purchaseId, f.purchaseTitle, f.itemTitle, f.contentType, f.format, f.fileName, f.expectedSize, f.checksums?.md5 ?? null, f.checksums?.sha1 ?? null, f.supplemental === true]));
    })()`);
    await writeFile(join(evidence, file.replace(/[^\w.-]/gu, '_')), JSON.stringify(rows));
    return { files: rows.length, withMd5: rows.filter(r => r[8]).length, withSize: rows.filter(r => r[7] != null).length };
  },
  // Read-only: the saved per-file results of every selected backup location (state, reason, local
  // path, checksum result) written to the evidence directory for local analysis. Kept out of version
  // control: it names a personal library's files.
  async 'backup-results'({file = 'backup-results.json'}) {
    const rows = await ext(`(async () => {
      const db = await LibraryDownloadStore.indexedDB(indexedDB, 'hcl-downloads-humble'), { humbleAccountId: account } = await chrome.storage.local.get({ humbleAccountId: null });
      return db.tx(['locations', 'verifications'], 'readonly', async t => {
        const out = [];
        for (const l of (await t.query('locations', {})).filter(l => l.kind === 'selected-folder'))
          for (const v of await t.query('verifications', { prefix: [account, l.id] })) out.push([l.label, v.fileKey, v.state, v.reason, v.relativePath, v.localSize, v.checksum?.result ?? null, v.method ?? null]);
        return out;
      });
    })()`);
    await writeFile(join(evidence, file.replace(/[^\w.-]/gu, '_')), JSON.stringify(rows));
    const tally = {}; for (const r of rows) { const k = r[0] + ': ' + r[2] + (r[6] ? ' (checksum ' + r[6] + ')' : ''); tally[k] = (tally[k] ?? 0) + 1; }
    return tally;
  },
  // Read-only: how the saved results of all backup locations together cover the account's
  // purchases and files (counts only; nothing is written).
  async 'backup-union'() {
    return ext(`(async () => {
      const db = await LibraryDownloadStore.indexedDB(indexedDB, 'hcl-downloads-humble'), { humbleAccountId: account } = await chrome.storage.local.get({ humbleAccountId: null });
      const FOUND = new Set(['located', 'probable', 'needs-checksum', 'ambiguous', 'mismatch']);
      return db.tx(['locations', 'verifications', 'files'], 'readonly', async t => {
        const locations = (await t.query('locations', {})).filter(l => l.kind === 'selected-folder').sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
        const files = await t.query('files', { prefix: [account] }), byFile = new Map();
        const perLocation = [];
        for (const l of locations) {
          const vs = await t.query('verifications', { prefix: [account, l.id] }), states = {};
          for (const v of vs) { states[v.state] = (states[v.state] ?? 0) + 1; if (FOUND.has(v.state)) { const s = byFile.get(v.fileKey) ?? new Set(); s.add(l.id); byFile.set(v.fileKey, s); } }
          perLocation.push({ coverage: vs[0]?.coverage ?? null, results: vs.length, states });
        }
        const purchases = new Map();
        for (const f of files) { const p = purchases.get(f.purchaseId) ?? { files: 0, found: 0, where: new Set(), types: new Set() }; purchases.set(f.purchaseId, p); p.files++; p.types.add(f.contentType); const w = byFile.get(f.fileKey); if (w) { p.found++; for (const id of w) p.where.add(id); } }
        const list = [...purchases.values()], tally = (l, k) => l.reduce((m, x) => { const v = k(x); m[v] = (m[v] ?? 0) + 1; return m; }, {});
        const ids = locations.map(l => l.id), label = p => p.where.size === 0 ? 'neither' : p.where.size === 2 ? 'both' : 'only location ' + (ids.indexOf([...p.where][0]) + 1);
        return { locations: locations.length, perLocation, files: files.length, filesFoundSomewhere: byFile.size, filesInBoth: [...byFile.values()].filter(s => s.size > 1).length,
          purchases: list.length, purchasesBy: tally(list, label),
          purchasesNoFileFoundByType: tally(list.filter(p => p.where.size === 0), p => [...p.types].sort().join('+')),
          purchasesPartlyFound: list.filter(p => p.found > 0 && p.found < p.files).length,
          purchasesFullyFound: list.filter(p => p.found === p.files).length };
      });
    })()`);
  },
  // Saves a reviewed check with the chosen coverage (only after the person approved it).
  async 'backup-save'({coverage = 'partial', categories = [], allFormats = false, keepFolders = true, keepLayout = false}) {
    return ext(`(async () => {
      if (!HumbleBackupView.review) return { saved: false, reason: 'no review' };
      document.querySelector('input[name="dl-backup-coverage"][value=${JSON.stringify(coverage)}]').click();
      for (const x of document.querySelectorAll('#dl-backup-coverage-types input')) x.checked = ${JSON.stringify(categories)}.includes(x.value);
      document.getElementById('dl-backup-coverage-all-formats').checked = ${allFormats === true};
      document.getElementById('dl-backup-coverage').dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('dl-backup-keep-folders').checked = ${keepFolders === true}; document.getElementById('dl-backup-keep-layout').checked = ${keepLayout === true};
      await new Promise(r => setTimeout(r, 500)); const counts = HumbleBackupView.review.rows.reduce((m, x) => (m[x.state] = (m[x.state] ?? 0) + 1, m), {});
      document.getElementById('dl-backup-apply').click();
      for (let n = 0; n < 600 && !/Saved \\d/u.test(document.getElementById('dl-backup-progress').textContent); n++) await new Promise(r => setTimeout(r, 100));
      return { counts, progress: document.getElementById('dl-backup-progress').textContent.replace(/“[^”]*”/gu, '“…”') }; })()`);
  },
  // A bounded investigation of the provider's purchase-level dates: reads each purchase page in the
  // Humble tab, at most one at a time and spacingMs apart, and returns only the date fields found.
  async 'date-probe'({path, spacingMs = 2000, max = 15}) {
    const sample = JSON.parse(await readFile(path, 'utf8')).slice(0, max), ids = sample.map(s => s.parentId);
    const found = await panelEval(`(async () => { const ids = ${JSON.stringify(ids)}, out = [];
      for (const [i, id] of ids.entries()) {
        if (i) await new Promise(r => setTimeout(r, ${Number(spacingMs)}));
        const r = await fetch('/home/library/' + encodeURIComponent(id), { credentials: 'same-origin', redirect: 'manual', cache: 'no-store', headers: { Accept: 'text/html' } });
        if (r.status !== 200) { out.push({ i, status: r.status || r.type }); break; }
        const t = (await r.text()).replace(/\\\\"/gu, '"'), at = t.indexOf('"userLibraryItem"'), part = at >= 0 ? t.slice(at, at + 200000) : t;
        const pick = k => { const m = new RegExp('"' + k + '":"([^"]{4,40})"').exec(part); return m ? m[1] : null; };
        out.push({ i, status: 200, releaseDate: pick('releaseDate'), choiceDate: pick('choiceDate'), type: pick('type'), anchored: at >= 0 });
      } return out; })()`);
    return found.map(x => ({...x, purchasedAt: sample[x.i]?.at ?? null, parentType: sample[x.i]?.type ?? null}));
  },
  // An expression in the Humble tab's own page context (a bounded investigation the driver paces;
  // the guard counts its requests as page traffic, so the driver's caller reports them).
  async 'humble-eval'({expression}) { return panelEval(expression); },
  async idle() {
    await haltOperations('waiting for the next validation step');
    operation = null;
    phase = {name: 'idle', startedAt: Date.now(), budget: 0};
    guard.phase(phase.name, phase.budget);
    return {idle: true};
  },
  async 'reload-extension'() {
    if (phase.name !== 'idle' || operation || stopped) throw Error('The guard must be idle before reloading the extension.');
    const active = await ext(LIST);
    if (active.some(d => d.owned && d.state === 'in_progress')) throw Error('A download is still running.');
    await session.reloadExtension();
    const r = await hbState();
    if (r.error) throw Error(r.error);
    return r;
  },
  async close() { closing = true; return {closing: true}; }
};
let pilot = [], closing = false;

// The Backup view's current review as counts: states and reasons, how files matched, recognized
// purchase folders, and what each coverage choice would mark missing. Folder names are reduced to
// their date shape (YYMMDD_, 000000_, none).
const REVIEW = `(() => {
  const r = HumbleBackupView.review, B = LibraryDownloadBackup; if (!r) return null;
  const tally = (list, key) => list.reduce((m, x) => { const k = String(key(x)); m[k] = (m[k] ?? 0) + 1; return m; }, {});
  const found = r.rows, wanted = found.filter(x => x.wanted), located = found.filter(x => x.state === 'located');
  const shape = name => /^0{6}_/u.test(name) ? '000000_' : /^\\d{6}_/u.test(name) ? 'YYMMDD_' : /^\\d{8}_/u.test(name) ? 'YYYYMMDD_' : /^\\d{4}-\\d{2}-\\d{2}_/u.test(name) ? 'YYYY-MM-DD_' : 'no date';
  const folders = r.folders ?? B.recognizedFolders(found);
  const modes = {}; for (const [name, c] of [['partial (default)', { mode: 'partial' }], ['purchases found here', { mode: 'purchases' }], ['complete place', { mode: 'complete' }], ['complete place, all formats', { mode: 'complete', formats: 'all' }]])
    modes[name] = tally(B.applyCoverage(r.found, c).filter(x => x.wanted || c.formats === 'all'), x => x.state);
  return { complete: r.complete, level: r.level, localFiles: HumbleBackupView.source?.entries?.length ?? null, partialTransfers: r.partial.length, ignoredFolders: r.ignored, rejected: r.rejected, truncated: r.truncated,
    scope: r.scope ? { place: r.scope.prefix ? 'folder of the library (' + r.scope.prefix.split('/').length + ' levels)' : 'whole library', offsetLevels: r.scope.offset ? r.scope.offset.split('/').length : 0 } : null, coverage: r.coverage,
    expectedFiles: found.length, preferredFiles: wanted.length, purchases: new Set(found.map(x => x.purchaseId)).size, purchasesWithFileFound: new Set(found.filter(x => ['located', 'probable', 'needs-checksum', 'ambiguous', 'mismatch'].includes(x.state)).map(x => x.purchaseId)).size,
    states: tally(found, x => x.state), preferredStates: tally(wanted, x => x.state), reasons: tally(found.filter(x => x.state !== 'located'), x => x.state + ': ' + x.reason),
    locatedBy: tally(located, x => x.match), checksums: tally(found.filter(x => x.checksum), x => x.state + ': ' + x.reason + ': ' + x.checksum.result), reasonsAll: tally(found, x => x.state + ': ' + x.reason), expectedPathFolderDate: tally(located.filter(x => x.match === 'expected-path'), x => x.folderExact ? 'same name and date' : 'date differs or absent'),
    localFolderDateShapes: tally(located.filter(x => x.folder), x => shape(x.folder.name)), sizes: tally(found.filter(x => x.state !== 'unknown' && x.state !== 'missing'), x => x.size),
    nameKinds: tally(found.filter(x => x.nameKind), x => x.nameKind), equivalentContent: found.filter(x => x.equivalent).length, providerEmptyFiles: found.filter(x => x.expectedSize === 0).length,
    byType: tally(wanted, x => x.contentType + ': ' + x.state), recognizedPurchaseFolders: folders.length, recognizedFolderDateShapes: tally(folders, f => shape(f.folder)), recognizedLayouts: Object.keys(tally(folders, f => f.layout)).length,
    missingByCoverage: modes };
})()`;

// File and purchase quality from the download database, for the active account (counts only).
function QUALITY(only) {
  return `(async () => {
  const only = ${JSON.stringify(only)}, s = await chrome.storage.local.get({ humbleAccountId: null }), account = s.humbleAccountId;
  const db = await new Promise((ok, no) => { const r = indexedDB.open('hcl-downloads-humble'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); r.onupgradeneeded = () => { r.transaction.abort(); no(Error('no database')); }; });
  const range = IDBKeyRange.bound([account], [account, []]);
  const all = store => new Promise((ok, no) => { const r = db.transaction(store, 'readonly').objectStore(store).getAll(range); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
  let files = await all('files'), purchases = await all('purchases'); db.close();
  if (only) { const set = new Set(only); files = files.filter(f => set.has(f.purchaseId)); purchases = only.map(id => purchases.find(p => p.purchaseId === id) ?? { purchaseId: id, status: 'not-read', items: [] }); }
  const tally = (list, key) => list.reduce((m, x) => { const k = String(key(x)); m[k] = (m[k] ?? 0) + 1; return m; }, {});
  const items = purchases.flatMap(p => (p.items ?? []).map(i => ({ ...i, purchaseId: p.purchaseId })));
  const byItem = new Map(); for (const f of files) { const k = f.purchaseId + '|' + f.itemId; if (!byItem.has(k)) byItem.set(k, []); byItem.get(k).push(f); }
  const multiFormat = [...byItem.values()].filter(l => new Set(l.map(f => f.format)).size > 1).length;
  const multiPart = [...byItem.values()].filter(l => Object.values(tally(l, f => f.format + '|' + f.platform)).some(n => n > 1)).length;
  const byLink = tally(files, f => f.providerRef?.link), sharedLinks = Object.values(byLink).filter(n => n > 1).length;
  const content = new Map(); for (const f of files) if (f.checksums?.md5 && f.expectedSize != null) { const k = f.checksums.md5 + '|' + f.expectedSize; content.set(k, (content.get(k) ?? 0) + 1); }
  const linkFacts = new Map(); let conflicting = 0; for (const f of files) { const k = f.providerRef?.link, v = JSON.stringify([f.expectedSize, f.checksums?.md5, f.checksums?.sha1]); if (linkFacts.has(k) && linkFacts.get(k) !== v) conflicting++; linkFacts.set(k, v); }
  const known = files.filter(f => Number.isSafeInteger(f.expectedSize));
  const purchaseRef = id => only ? 'pilot ' + (only.indexOf(id) + 1) : null;
  return {
    purchases: purchases.length, purchaseStatus: tally(purchases, p => p.status), itemResolutions: tally(items, i => i.resolution), itemProblems: tally(items.flatMap(i => i.problems ?? []), x => x),
    purchasesWithoutFiles: purchases.filter(p => !files.some(f => f.purchaseId === p.purchaseId)).length, purchasesWithKeysToo: purchases.filter(p => p.redeemElsewhere > 0).length, unparsedItems: purchases.reduce((n, p) => n + (p.unparsed ?? 0), 0),
    staleFiles: files.filter(f => f.staleSince).length, files: files.length, uniqueFileKeys: new Set(files.map(f => f.fileKey)).size, sharedProviderLinks: sharedLinks, identicalContentGroups: [...content.values()].filter(n => n > 1).length, conflictingLinkFacts: conflicting,
    knownSize: known.length, unknownSize: files.length - known.length, knownBytes: known.reduce((n, f) => n + f.expectedSize, 0), zeroSize: files.filter(f => f.expectedSize === 0).length,
    md5: files.filter(f => f.checksums?.md5).length, sha1: files.filter(f => f.checksums?.sha1).length, both: files.filter(f => f.checksums?.md5 && f.checksums?.sha1).length, neither: files.filter(f => !f.checksums?.md5 && !f.checksums?.sha1).length,
    byContentType: tally(files, f => f.contentType), byFormat: tally(files, f => f.format), byPlatform: tally(files, f => f.providerRef?.platform), supplemental: files.filter(f => f.supplemental).length,
    zipFiles: files.filter(f => f.format === 'zip').length, zipLabelled: tally(files.filter(f => /\\.zip$/iu.test(f.fileName)), f => f.format), unknownFormat: files.filter(f => f.format === 'unknown').length, unknownContentType: files.filter(f => f.contentType === 'unknown').length,
    itemsWithFiles: byItem.size, multiFormatItems: multiFormat, multiPartItems: multiPart, signedLinkFields: files.filter(f => /[?&](?:t|ttl|sig|signature|expires|token)=/iu.test(JSON.stringify(f))).length,
    observedAt: { oldest: files.map(f => f.observedAt).sort()[0] ?? null, newest: files.map(f => f.observedAt).sort().at(-1) ?? null },
    ...(only ? { perPilot: purchases.map(p => ({ pilot: purchaseRef(p.purchaseId), status: p.status, items: tally(p.items ?? [], i => i.resolution), files: files.filter(f => f.purchaseId === p.purchaseId).length,
      formats: tally(files.filter(f => f.purchaseId === p.purchaseId), f => f.format), sizes: files.filter(f => f.purchaseId === p.purchaseId && Number.isSafeInteger(f.expectedSize)).length,
      md5: files.filter(f => f.purchaseId === p.purchaseId && f.checksums?.md5).length, sha1: files.filter(f => f.purchaseId === p.purchaseId && f.checksums?.sha1).length,
      fieldsPresent: [...new Set(files.filter(f => f.purchaseId === p.purchaseId).flatMap(f => Object.keys(f)))].sort(), providerRefFields: [...new Set(files.filter(f => f.purchaseId === p.purchaseId).flatMap(f => Object.keys(f.providerRef ?? {})))].sort() })) } : {})
  };
})()`;
}

// Expected paths from the production planner for every verified purchase, under one organization
// preset. The plan is computed in the manager page and never submitted; only aggregates and a few
// sample paths return (a whole plan is too large for the debugging pipe). Nothing is written.
const pathReport = ({preset, root, samples}) => ext(`(async () => {
  const PRESET = ${JSON.stringify(preset)}, ROOT = ${JSON.stringify(root)}, SAMPLES = ${Number(samples)};
  const send = (op, payload = {}) => chrome.runtime.sendMessage({ type: 'HCL_DL', op, ...payload }).then(r => { if (!r?.ok) throw Error(r?.error ?? 'no reply'); return r.result; });
  const inv = await send('inventory'), ids = inv.purchases.filter(p => p.detailsLoadedAt).map(p => p.purchaseId);
  const dated = new Set(inv.purchases.filter(p => p.purchasedAt).map(p => p.purchaseId));
  const out = { preset: PRESET, root: ROOT, purchases: ids.length, datedPurchases: ids.filter(i => dated.has(i)).length };
  for (const [label, policy] of [['preferred', {}], ['all-formats', { mode: 'all', supplemental: true }]]) {
    const p = await send('plan', { purchaseIds: ids, policy, organization: { preset: PRESET, root: ROOT }, expectedAccount: inv.accountId });
    const targets = p.entries.map(e => e.target), selected = p.entries.filter(e => e.include);
    const unsafe = targets.filter(t => typeof t !== 'string' || /^[\\\\/]|^[A-Za-z]:|(^|[\\\\/])\\.\\.([\\\\/]|$)|[<>:"|?*\\u0000-\\u001f\\\\]/u.test(t));
    const seg = t => t.split('/');
    const category = t => { const s = seg(t); return s[1] === 'Books' ? 'Books/' + s[2] : s[1]; };
    const dateOf = t => { const f = seg(t).find(x => /^\\d{6}_/u.test(x)); return f ? (f.startsWith('000000_') ? 'undated (000000)' : 'dated') : 'no date folder'; };
    const tally = (list, key) => list.reduce((m, x) => { const k = key(x); m[k] = (m[k] ?? 0) + 1; return m; }, {});
    const lower = targets.map(t => t.toLowerCase()), dup = lower.length - new Set(lower).size;
    // Two entries for one purchase folder should share it; two purchases never share a folder.
    const folderOwners = new Map(); for (const e of p.entries) { const f = seg(e.target).slice(0, -1).join('/').toLowerCase(); if (!folderOwners.has(f)) folderOwners.set(f, new Set()); folderOwners.get(f).add(e.purchaseId); }
    out[label] = { entries: p.entries.length, selected: selected.length, excluded: p.excluded.length, unresolved: p.unresolved.length, summary: p.summary,
      duplicateTargets: dup, unsafe: unsafe.length, rootOk: targets.every(t => t.startsWith(ROOT + '/')), maxLength: Math.max(0, ...targets.map(t => t.length)), maxSegments: Math.max(0, ...targets.map(t => seg(t).length)),
      byCategory: tally(targets, category), byDate: tally(targets, dateOf), folders: p.folders.length, foldersSuffixed: p.folders.filter(f => f.state === 'new-with-suffix').length,
      foldersSharedByPurchases: [...folderOwners.values()].filter(s => s.size > 1).length, providerNameKept: p.entries.filter(e => seg(e.target).at(-1) === e.fileName).length,
      nameChanged: p.entries.filter(e => seg(e.target).at(-1) !== e.fileName).length, nameChangeKinds: tally(p.entries.filter(e => seg(e.target).at(-1) !== e.fileName), e => / \\[[0-9a-f]{6}\\]\\.[^.]+$/u.test(seg(e.target).at(-1)) ? 'hash suffix (clash)' : seg(e.target).at(-1).length < e.fileName.length ? 'shortened or sanitized' : 'other'),
      statuses: tally(p.entries, e => e.status), excludedReasons: tally(p.excluded, x => x.reason), selectedByFormat: tally(selected, e => e.format), selectedBytes: selected.reduce((n, e) => n + (e.expectedSize ?? 0), 0),
      ...(label === 'preferred' ? { samples: [...new Map(selected.map(e => [category(e.target) + '|' + dateOf(e.target), e])).values()].slice(0, SAMPLES).map(e => ({ target: e.target, format: e.format, contentType: e.contentType })) } : {}) };
  }
  return out;
})()`);

const summary = () => { const s = guard.summary(); return {starts: s.starts, totalBytes: s.totalBytes, stopped: s.stopped, violations: s.violations.map(v => ({...v, detail: JSON.parse(scrub(JSON.stringify(v.detail)))})), traffic: s.traffic, transfers: s.transfers.length}; };

// ------------------------------------------------------------------ main loop
let busy = null, lastStatus = 0;
const runCommand = async file => {
  const n = file.replace(/^cmd-|\.json$/gu, ''), cmd = JSON.parse(await readFile(join(control, file), 'utf8'));
  await rename(join(control, file), join(control, 'done-' + file));
  log('command ' + n + ': ' + cmd.op);
  let result;
  try { if (!Object.hasOwn(OPS, cmd.op)) throw Error('unknown op'); result = {ok: true, value: await OPS[cmd.op](cmd)}; }
  catch (e) { result = {ok: false, error: String(e?.message ?? e).slice(0, 500)}; }
  await writeFile(join(control, 'res-' + n + '.json'), JSON.stringify(result, null, 1));
  log('result ' + n + ': ' + (result.ok ? 'ok' : 'error ' + result.error));
};
const final = await enforce(session, guard, {destinations: [downloads], revoke: false, stopFile, traffic: true, log, onNet: tally,
  onStop: async () => { stopped = guard.summary().violations.map(v => v.code).join(', ') || 'stop'; await haltOperations(stopped); },
  until: async () => {
    if (!busy) {
      const next = (await readdir(control)).filter(f => /^cmd-\d+\.json$/u.test(f)).sort((a, b) => Number(a.slice(4, -5)) - Number(b.slice(4, -5)))[0];
      if (next) busy = runCommand(next).catch(e => log('command failed: ' + e.message)).finally(() => { busy = null; });
    }
    // Phase time limit: the running operation is paused at its checkpoint.
    if (operation && config.phaseMinutes && Date.now() - phase.startedAt > config.phaseMinutes * 60000 && !stopped) { log('phase time limit reached'); await haltOperations('phase time limit'); operation = null; }
    if (Date.now() - lastStatus > 5000) { lastStatus = Date.now(); await writeFile(join(evidence, 'guard-status.json'), JSON.stringify({at: new Date().toISOString(), phase, stopped, guard: summary(), accounting}, null, 1)).catch(() => {}); }
    return closing && !busy;
  }});
await writeFile(join(evidence, 'guard-final.json'), JSON.stringify({...summary(), accounting, log: final.log.map(e => JSON.parse(scrub(JSON.stringify(e))))}, null, 1));
log('closing browser'); await session.close(); process.exit(0);
