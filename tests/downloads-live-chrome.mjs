// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
// Live-provider download validation in a dedicated, visible Chrome profile.
//
//   node tests/downloads-live-chrome.mjs [--sync recent|full] [--select ebook|comic|audiobook|supplement,...]
//                                         [--max-mb <per file>] [--inspect <purchases per type>]
//
// The profile is separate from every everyday browser profile, so nothing is shared with an installed
// Humble Library and no browser session is copied: the tester signs in to Humble in the window this
// opens, once. The script never reads cookies or credentials. It loads the validation package
// (tests/downloads-live-package.mjs --chrome), uses its Library panel to establish the account scope,
// reads download details for a few purchases, and downloads only files that fit the size limits,
// keeping a running total against the authorized live-download budget.
//
// Output is sanitized: formats, sizes, states and response structure, never titles, file names,
// identifiers or links. Files go to "HB download validation" in the profile's download folder.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {readFile, writeFile, mkdir, stat, access, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {setTimeout as pause} from 'node:timers/promises';
import {chromePipe} from './native-protocol.mjs';
import {buildValidationPackage, VALIDATION_FOLDER} from './downloads-live-package.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback; };
const BASE = join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'HB-download-validation'), PROFILE = join(BASE, 'chrome-profile'), LEDGER = join(BASE, 'live-download-ledger.json');
const DOWNLOADS = arg('downloads', join(homedir(), 'Downloads')), SYNC = arg('sync', null), SELECT = (arg('select', 'ebook') ?? '').split(',').filter(Boolean);
let MAX_FILE = Number(arg('max-mb', '20')) * 1024 * 1024, INSPECT = Number(arg('inspect', '6'));
const BUDGET = 200 * 1024 * 1024;
const OUT = join(process.cwd(), 'dist', 'download-validation-chrome');
const binary = process.env.CHROME_BIN ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const say = (...a) => console.log('[live]', ...a);

const ledger = await readFile(LEDGER, 'utf8').then(JSON.parse, () => ({bytes: 0, files: []}));
// Everything in the validation folder counts against the budget, whatever the ledger says, so files
// written by a defect are never forgotten.
const DOWNLOADS_DIR = arg('downloads', join(homedir(), 'Downloads'));
async function folderBytes() {
  let total = 0, count = 0;
  const walk = async dir => { for (const e of await readdir(dir, {withFileTypes: true}).catch(() => [])) { const f = join(dir, e.name); if (e.isDirectory()) await walk(f); else { total += (await stat(f).catch(() => ({size: 0}))).size; count++; } } };
  await walk(join(DOWNLOADS_DIR, VALIDATION_FOLDER)); return {bytes: total, count};
}
{ const on = await folderBytes(); if (on.bytes > ledger.bytes) { ledger.files.push({at: new Date().toISOString(), note: 'validation folder holds more than recorded', bytes: on.bytes - ledger.bytes, files: on.count}); ledger.bytes = on.bytes; await mkdir(BASE, {recursive: true}); await writeFile(LEDGER, JSON.stringify(ledger, null, 2)); } }
say(`live downloads so far: ${ledger.files.length} files, ${(ledger.bytes / 1048576).toFixed(1)} MiB of the ${BUDGET / 1048576} MiB budget`);

const extension = await buildValidationPackage({chrome: true});
await mkdir(PROFILE, {recursive: true}); await mkdir(OUT, {recursive: true});
const fresh = await access(join(PROFILE, 'Default')).then(() => false, () => true);
if (fresh) await mkdir(join(PROFILE, 'Default'));
// Download folder without prompts, and "continue where you left off", so the Humble session (a
// browser-session sign-in) survives the driver closing and reopening this dedicated profile.
const prefsFile = join(PROFILE, 'Default', 'Preferences'), prefs = await readFile(prefsFile, 'utf8').then(JSON.parse, () => ({}));
prefs.download = {...prefs.download, default_directory: DOWNLOADS, prompt_for_download: false, directory_upgrade: true};
prefs.session = {...prefs.session, restore_on_startup: 1};
// Chrome disables unpacked extensions at startup unless developer mode is on in the profile.
prefs.extensions = {...prefs.extensions, ui: {...prefs.extensions?.ui, developer_mode: true}};
await writeFile(prefsFile, JSON.stringify(prefs));

const child = spawn(binary, ['--no-first-run', '--no-default-browser-check', `--user-data-dir=${PROFILE}`, '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', 'about:blank'], {stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe']});
child.stderr.on('data', () => {});
const driver = chromePipe(child);
let exitCode = 0;
try {
  let {id} = await driver.send('Extensions.loadUnpacked', {path: extension});
  const open = async url => { const {targetId} = await driver.send('Target.createTarget', {url}); return (await driver.send('Target.attachToTarget', {targetId, flatten: true})).sessionId; };
  const evaluate = async (session, expression, userGesture = false) => {
    const r = await driver.send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true, userGesture}, session);
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  // Before any Humble tab can sign links: cancel whatever an earlier run left unfinished, so it is
  // never resumed behind this run's back.
  {
    const early = await open(`chrome-extension://${id}/downloads.html`);
    for (let n = 0; n < 100 && !await evaluate(early, `!!globalThis.chrome?.runtime?.sendMessage && document.readyState === 'complete'`).catch(() => false); n++) await pause(200);
    const send = message => evaluate(early, `chrome.runtime.sendMessage(${JSON.stringify(message)})`);
    const st = await send({type: 'HCL_DL', op: 'state'});
    const left = (st?.result?.items ?? []).filter(i => !['completed', 'cancelled'].includes(i.state));
    if (left.length) { const r = await send({type: 'HCL_DL', op: 'command', action: 'cancel', ids: left.map(i => i.id)}); say(`cancelled ${left.length} unfinished queue entries left by an earlier run (${r?.ok ? 'done' : 'failed: ' + r?.error})`); }
    await driver.send('Target.closeTarget', {targetId: (await driver.send('Target.getTargetInfo', {}, early)).targetInfo.targetId}).catch(() => {});
  }
  const humble = await open('https://www.humblebundle.com/home/library');
  const panelReady = () => evaluate(humble, `location.hostname === 'www.humblebundle.com' && location.pathname.startsWith('/home/library') && [...document.querySelectorAll('strong')].some(s => s.textContent.includes('download validation copy'))`).catch(() => false);
  if (!await panelReady()) {
    say('Sign in to Humble in the Chrome window that just opened, then open your Library (humblebundle.com/home/library). Waiting up to 20 minutes…');
    const until = Date.now() + 20 * 60000;
    let seen = '';
    while (!await panelReady()) {
      if (Date.now() > until) throw Error('Humble sign-in was not completed.');
      // The page path only (never a query string), so a stuck run says where it is waiting.
      const where = await evaluate(humble, `location.hostname + location.pathname + (document.querySelector('.hcl-sync-confirm') ? ' (panel present)' : '')`).catch(error => 'unreadable: ' + error.message.slice(0, 80));
      if (where !== seen) { say('waiting on ' + where); seen = where; }
      await pause(3000);
    }
  }
  say('Humble Library page is signed in and the validation panel is present.');
  let page;
  // After a reload the extension takes a moment to come back; a page opened too early is an error
  // page, so open a fresh one until the extension's own page answers.
  const openPage = async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      page = await open(`chrome-extension://${id}/downloads.html`);
      for (let n = 0; n < 50; n++) {
        if (await evaluate(page, `document.readyState === 'complete' && !!globalThis.LibraryDownloads && !!globalThis.chrome?.runtime?.getManifest`).catch(() => false)) return;
        await pause(200);
      }
      await driver.send('Target.closeTarget', {targetId: (await driver.send('Target.getTargetInfo', {}, page)).targetInfo.targetId}).catch(() => {});
      await pause(1000);
    }
    throw Error('the validation extension page did not open');
  };
  // A profile that already knows this unpacked extension may keep running an older copy: reload it
  // from disk, then confirm which build is running.
  const reloadExtension = async () => {
    await openPage(); await evaluate(page, 'chrome.runtime.reload(), true').catch(() => {}); await pause(2500);
    await openPage(); say('running build: ' + await evaluate(page, 'chrome.runtime.getManifest().version_name'));
  };
  await reloadExtension();
  // The Humble tab's content script belongs to the extension copy that was loaded when it opened.
  const reloadHumble = async () => { await driver.send('Page.reload', {}, humble); for (let n = 0; n < 60 && !await panelReady(); n++) await pause(1000); assert(await panelReady(), 'the Humble Library page came back signed in'); };
  await reloadHumble();
  const request = async (op, data = {}) => {
    const r = await evaluate(page, `chrome.runtime.sendMessage(${JSON.stringify({type: 'HCL_DL', op, ...data})})`);
    if (!r?.ok) throw Error(`${op}: ${r?.error ?? 'no reply'}`);
    return r.result;
  };
  // Turn downloads on the way a user does: the page's own button, as a user gesture. The Humble tab,
  // already open, must start answering without a reload.
  if (!(await request('state')).experimental) {
    await evaluate(page, `document.getElementById('dl-enable').click(), true`, true);
    say('selected Allow downloads on the validation page');
  }
  for (let n = 0; n < 40 && !((await request('state')).providerTabs > 0); n++) await pause(500);
  const tabs = (await request('state')).providerTabs;
  say(tabs > 0 ? 'the open Humble tab registered as the link provider without a reload' : 'the Humble tab did not register');
  assert(tabs > 0, 'a Humble tab is available for signing');

  // ---------------------------------------------------------------- account scope
  let inventory = await request('inventory');
  if (!inventory.bound || SYNC) {
    const mode = SYNC ?? 'recent';
    say(`running the validation panel's ${mode === 'full' ? 'Sync full Library' : 'Check recent purchases'} (read-only)…`);
    await evaluate(humble, `(() => { const box = document.querySelector('.hcl-sync-confirm input[type=checkbox]'); if (box && !box.closest('label').hidden && !box.checked) box.click();
      document.querySelector('button[data-action=${mode === 'full' ? 'full' : 'refresh'}]').click(); return true; })()`);
    await pause(4000);
    const until = Date.now() + 30 * 60000;
    for (;;) {
      const v = await evaluate(humble, `({ busy: !document.querySelector('button[data-action=pause]')?.hidden, idle: document.querySelector('button[data-action=refresh]')?.hidden === false })`);
      if (!v.busy && v.idle) break;
      if (Date.now() > until) throw Error('Library sync did not finish.');
      await pause(5000);
    }
    inventory = await request('inventory');
    assert(inventory.bound, 'the Library sync bound the account scope');
  }
  const byType = {}; for (const p of inventory.purchases) for (const t of p.contentTypes) byType[t] = (byType[t] ?? 0) + 1;
  say(`account scope bound; ${inventory.purchases.length} purchases with DRM-free items; by media type ${JSON.stringify(byType)}`);

  // ---------------------------------------------------------------- metadata and selection
  const ALL = {mode: 'all', supplemental: true, layout: 'type-purchase', redownload: false}, PREFERRED = {mode: 'preferred', supplemental: true, layout: 'type-purchase', redownload: false};
  const WANT = {ebook: {type: 'book', formats: ['epub', 'pdf']}, comic: {type: 'comic', formats: ['cbz', 'cbr', 'pdf']}, audiobook: {type: 'audiobook', formats: ['mp3', 'm4b', 'm4a']}, supplement: {type: null, formats: null}};
  const recent = list => [...list].sort((a, b) => String(b.purchasedAt ?? b.firstSeenAt ?? '').localeCompare(String(a.purchasedAt ?? a.firstSeenAt ?? '')));
  const inspected = new Map(), results = {inspected: [], downloads: []};
  async function details(p) {
    if (inspected.has(p.purchaseId)) return inspected.get(p.purchaseId);
    const meta = await request('metadata', {purchaseId: p.purchaseId});
    let value = {meta, all: null, preferred: null};
    if (meta.ok) value = {meta, all: await request('plan', {purchaseIds: [p.purchaseId], policy: ALL}), preferred: await request('plan', {purchaseIds: [p.purchaseId], policy: PREFERRED})};
    if (meta.ok) inspected.set(p.purchaseId, value);
    const count = (list, f) => list.reduce((o, x) => { const k = f(x); o[k] = (o[k] ?? 0) + 1; return o; }, {});
    results.inspected.push(meta.ok ? {
      resolutions: count(meta.items, i => i.resolution), files: meta.files, redeemElsewhere: meta.redeemElsewhere,
      allFormats: count(value.all.entries, e => e.contentType + ':' + e.format + (e.supplemental ? ':supplement' : '')),
      preferredChosen: count(value.preferred.entries, e => e.contentType + ':' + e.format + (e.supplemental ? ':supplement' : '')),
      preferredNotes: value.preferred.notes.map(n => n.note), excludedReasons: count(value.preferred.excluded, x => x.reason),
      sizesKnown: value.all.entries.filter(e => e.expectedSize !== null).length, checksums: value.all.entries.filter(e => e.hasChecksum).length
    } : {error: meta.code});
    say(`read details: ${JSON.stringify(results.inspected.at(-1))}`);
    if (!meta.ok && ['provider-unavailable', 'signin', 'account', 'rate-limited', 'incompatible'].includes(meta.code)) throw Error('stopped: ' + meta.code);
    return value;
  }
  async function choose(kind) {
    const want = WANT[kind]; assert(want, 'unknown --select ' + kind);
    const candidates = recent(inventory.purchases.filter(p => !want.type || p.contentTypes.includes(want.type))).slice(0, INSPECT);
    // The first live file is held to 50 MB whatever --max-mb says.
    const limit = Math.min(MAX_FILE, BUDGET - ledger.bytes, ledger.files.length ? Infinity : 50 * 1024 * 1024);
    let best = null;
    for (const p of candidates) {
      const d = await details(p); if (!d.all) continue;
      for (const e of d.all.entries) {
        if (e.expectedSize === null || e.expectedSize > limit || e.status !== 'new') continue;
        if (kind === 'supplement' ? !e.supplemental : e.supplemental || e.contentType !== want.type || !want.formats.includes(e.format)) continue;
        if (!best || e.expectedSize < best.entry.expectedSize) best = {purchaseId: p.purchaseId, entry: e};
      }
      if (best) break;
    }
    return best;
  }
  async function download({purchaseId, entry}) {
    say(`downloading one ${entry.contentType} ${entry.format}${entry.supplemental ? ' supplement' : ''} file of ${(entry.expectedSize / 1048576).toFixed(2)} MiB (Humble's size)…`);
    const q = await request('enqueue', {purchaseIds: [purchaseId], policy: ALL, fileKeys: [entry.fileKey]});
    // Already queued by an earlier, held round: that queue entry is the one to follow.
    if (q.added !== 1) assert((await request('state')).items.some(i => i.fileKey === entry.fileKey && !['completed', 'cancelled'].includes(i.state)), 'exactly one file queued');
    const until = Date.now() + 20 * 60000, before = await folderBytes(); let item;
    for (;;) {
      // Tripwire: more than the one planned file landing (a re-download loop, another queued file)
      // stops every transfer at once.
      const now = await folderBytes();
      if (now.count > before.count + 1 || now.bytes > before.bytes + entry.expectedSize * 1.25 + 1048576) {
        await request('command', {action: 'pause-all'}).catch(() => {});
        const st = await request('state').catch(() => ({items: []}));
        await request('command', {action: 'cancel', ids: st.items.filter(i => !['completed', 'cancelled'].includes(i.state)).map(i => i.id)}).catch(() => {});
        ledger.bytes += now.bytes - before.bytes; ledger.files.push({at: new Date().toISOString(), note: 'tripwire', bytes: now.bytes - before.bytes, files: now.count - before.count}); await writeFile(LEDGER, JSON.stringify(ledger, null, 2));
        throw Error(`tripwire: ${now.count - before.count} files, ${((now.bytes - before.bytes) / 1048576).toFixed(2)} MiB arrived for one planned file; queue paused and cancelled`);
      }
      item = (await request('state')).items.find(i => i.fileKey === entry.fileKey);
      if (['completed', 'failed', 'unresolved', 'cancelled', 'needs-signin'].includes(item?.state)) break;
      if (Date.now() > until) throw Error('download did not finish: ' + item?.state);
      await pause(1000);
    }
    const history = (await request('history')).find(h => h.fileKey === entry.fileKey);
    // The browser's own record of the download this extension started, for the size on disk.
    const browser = await evaluate(page, "chrome.downloads.search({ limit: 100, orderBy: ['-startTime'] }).then(list => list.filter(d => d.byExtensionId === chrome.runtime.id).map(d => ({ filename: d.filename, state: d.state, fileSize: d.fileSize, exists: d.exists, mime: d.mime, host: new URL(d.finalUrl || d.url).hostname })))");
    const target = (history?.target ?? entry.target).split('/'), name = target.at(-1), dot = name.lastIndexOf('.'), stem = dot > 0 ? name.slice(0, dot) : name;
    const folder = '/' + target.slice(0, -1).join('/') + '/';
    const mine = browser.filter(d => { const f = d.filename.replace(/\\/gu, '/'); return f.includes(folder) && f.split('/').at(-1).startsWith(stem); });
    const disk = mine[0] ? await stat(mine[0].filename).then(s => s.size, () => null) : null;
    const row = {contentType: entry.contentType, format: entry.format, label: entry.label && /^(?:[A-Za-z0-9]{1,6}(?: \([A-Za-z0-9 ]{1,12}\))?|Supplements?)$/iu.test(entry.label) ? entry.label : '(label)', supplemental: entry.supplemental,
      state: item.state, error: item.error, attempts: item.attempts, expectedSize: entry.expectedSize, browserBytes: mine[0]?.fileSize ?? null, diskBytes: disk,
      sizeCheck: history?.sizeCheck ?? null, renamedByBrowser: history?.renamedByBrowser ?? null, evidence: history?.evidence ?? null, downloadHost: mine[0]?.host ?? null, mime: mine[0]?.mime ?? null};
    results.downloads.push(row); say('result: ' + JSON.stringify(row));
    const arrived = (await folderBytes()).bytes - before.bytes;
    if (arrived > 0 || item.state === 'completed') { ledger.bytes += Math.max(arrived, 0); ledger.files.push({at: new Date().toISOString(), contentType: entry.contentType, format: entry.format, bytes: Math.max(arrived, 0)}); await writeFile(LEDGER, JSON.stringify(ledger, null, 2)); }
    return row;
  }

  async function work(select) {
  for (const kind of select) {
    const chosen = await choose(kind);
    if (!chosen) { say(`no ${kind} file within ${(Math.min(MAX_FILE, BUDGET - ledger.bytes) / 1048576).toFixed(0)} MiB among the ${INSPECT} most recent candidate purchases; not downloaded`); results.downloads.push({kind, state: 'not-selected'}); continue; }
    const row = await download(chosen);
    if (row.state !== 'completed') { exitCode = 1; break; }
  }
  const {report} = await request('diagnostics');
  const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
  await writeFile(join(OUT, `live-results-${stamp}.json`), JSON.stringify({results, report}, null, 2));
  say(`signing host(s): ${JSON.stringify(report.provider.signing?.map(s => s.shape?.hosts))}; stored links found: ${JSON.stringify(report.storage)}`);
  say(`sanitized results and compatibility report: ${join(OUT, `live-results-${stamp}.json`)}`);
  say(`live downloads now: ${ledger.files.length} files, ${(ledger.bytes / 1048576).toFixed(1)} MiB`);
  }
  // Each round's failure is reported, and the browser (and its Humble sign-in) stays open for the next.
  const round = async select => { try {
    const st = await request('state'), left = st.items.filter(i => !['completed', 'cancelled'].includes(i.state));
    if (left.length) { await request('command', {action: 'cancel', ids: left.map(i => i.id)}); say(`cancelled ${left.length} unfinished queue entries left by an earlier run`); }
    if (st.blocked || st.paused) { say('queue was held (' + (st.blocked?.reason ?? 'paused') + '); resuming it'); await request('command', {action: 'resume-all'}); }
    await work(select); } catch (error) { exitCode = 1; say('round stopped: ' + error.message); try { const {report} = await request('diagnostics'); await writeFile(join(OUT, `live-report-${Date.now()}.json`), JSON.stringify(report, null, 2)); say('compatibility report saved after the failure'); } catch {} } };
  await round(SELECT);
  // Further rounds: write {"id": n, "select": [...], "maxMb": n, "inspect": n} or {"id": n, "quit": true}
  // to dist/download-validation-chrome/control.json. Idle for two hours ends the session.
  const CONTROL = join(OUT, 'control.json'); let last = null, idleSince = Date.now();
  say('waiting for further rounds (control.json); the browser stays signed in');
  for (;;) {
    const c = await readFile(CONTROL, 'utf8').then(JSON.parse, () => null);
    if (c && c.id !== last) {
      last = c.id; idleSince = Date.now();
      if (c.quit) break;
      if (c.rebuild) {
        await buildValidationPackage({chrome: true}); ({id} = await driver.send('Extensions.loadUnpacked', {path: extension}));
        await reloadExtension(); await reloadHumble();
        for (let n = 0; n < 40 && !((await request('state')).providerTabs > 0); n++) await pause(500);
        say(`rebuilt and reloaded; Humble tabs registered: ${(await request('state')).providerTabs}`);
      }
      if (c.resumeAll) { await request('command', {action: 'resume-all'}); say('resumed the queue'); }
      if (c.maxMb) MAX_FILE = c.maxMb * 1024 * 1024; if (c.inspect) INSPECT = c.inspect;
      say(`round ${c.id}: ${JSON.stringify(c)}`); exitCode = 0; await round(c.select ?? []); say(`round ${c.id} done`);
    }
    if (Date.now() - idleSince > 2 * 3600000) break;
    await pause(3000);
  }
} catch (error) {
  exitCode = 1; console.error('[live] stopped:', error.message);
} finally {
  await driver.send('Browser.close').catch(() => {});
  setTimeout(() => { child.kill(); process.exit(exitCode); }, 1500);
}
