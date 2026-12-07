// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
// One live-validation round, run by tests/downloads-live-chrome.mjs. The host imports this module
// afresh for every command, so a change here takes effect without closing the browser or losing
// the tester's Humble sign-in.
//
// Command fields (all optional): select ["ebook"|"comic"|"audiobook"|"supplement", ...], maxMb (per
// file), inspect (purchases per type), sync ("recent"|"full"), rebuild (true: rebuild and reload the
// validation package), resumeAll (true).
//
// Output is sanitized: formats, sizes, states and response structure, never titles, file names,
// identifiers or links.
import assert from 'node:assert/strict';
import {readFile, writeFile, stat, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';

const ALL = {mode: 'all', supplemental: true, layout: 'type-purchase', redownload: false}, PREFERRED = {mode: 'preferred', supplemental: true, layout: 'type-purchase', redownload: false};
const WANT = {ebook: {type: 'book', formats: ['epub', 'pdf']}, comic: {type: 'comic', formats: ['cbz', 'cbr', 'pdf']}, audiobook: {type: 'audiobook', formats: ['mp3', 'm4b', 'm4a', 'zip']}, supplement: {type: null, formats: null}};
const UNFINISHED = i => !['completed', 'cancelled'].includes(i.state);

export async function run(ctx, cmd) {
  const {driver, open, evaluate, say, OUT, LEDGER, BUDGET, FOLDER} = ctx, s = ctx.state;
  const MAX_FILE = (cmd.maxMb ?? 20) * 1024 * 1024, INSPECT = cmd.inspect ?? 6;
  const ledger = await readFile(LEDGER, 'utf8').then(JSON.parse, () => ({bytes: 0, files: []}));
  const saveLedger = () => writeFile(LEDGER, JSON.stringify(ledger, null, 2));
  async function folderBytes() {
    let bytes = 0, count = 0;
    const walk = async dir => { for (const e of await readdir(dir, {withFileTypes: true}).catch(() => [])) { const f = join(dir, e.name); if (e.isDirectory()) await walk(f); else { bytes += (await stat(f).catch(() => ({size: 0}))).size; count++; } } };
    await walk(FOLDER); return {bytes, count};
  }

  // ---------------------------------------------------------------- pages
  const closeTarget = session => driver.send('Target.getTargetInfo', {}, session).then(r => driver.send('Target.closeTarget', {targetId: r.targetInfo.targetId})).catch(() => {});
  const panelReady = () => evaluate(ctx.humble, `location.hostname === 'www.humblebundle.com' && location.pathname.startsWith('/home/library') && [...document.querySelectorAll('strong')].some(s => s.textContent.includes('download validation copy'))`).catch(() => false);
  // A page opened while the extension restarts is an error page: open a fresh one until it answers.
  async function openPage() {
    if (s.page) { await closeTarget(s.page); s.page = null; }
    for (let attempt = 0; attempt < 10; attempt++) {
      const page = await open(`chrome-extension://${ctx.id}/downloads.html`);
      for (let n = 0; n < 50; n++) {
        if (await evaluate(page, `document.readyState === 'complete' && !!globalThis.LibraryDownloads && !!globalThis.chrome?.runtime?.getManifest`).catch(() => false)) { s.page = page; return page; }
        await pause(200);
      }
      await closeTarget(page); await pause(1000);
    }
    throw Error('the validation extension page did not open');
  }
  const pageAlive = async () => s.page && await evaluate(s.page, `!!globalThis.LibraryDownloads && !!globalThis.chrome?.runtime?.id`).catch(() => false);
  const request = async (op, data = {}) => {
    const r = await evaluate(s.page, `chrome.runtime.sendMessage(${JSON.stringify({type: 'HCL_DL', op, ...data})})`);
    if (!r?.ok) throw Error(`${op}: ${r?.error ?? 'no reply'}`);
    return r.result;
  };
  async function reloadHumble() {
    await driver.send('Page.reload', {}, ctx.humble);
    for (let n = 0; n < 60 && !await panelReady(); n++) await pause(1000);
  }
  // Sign-in is the tester's: wait for it as long as it takes, reporting where the tab is.
  async function waitForPanel() {
    let seen = '', reloaded = false;
    for (let n = 0; !await panelReady(); n++) {
      const where = await evaluate(ctx.humble, `location.hostname + location.pathname`).catch(() => 'unreadable');
      if (where !== seen) { say('waiting for the Humble Library page with the validation panel; tab is on ' + where); seen = where; }
      // Arriving at the Library inside the page (after sign-in) does not run content scripts.
      if (!reloaded && where === 'www.humblebundle.com/home/library' && n > 3) { say('Library page has no panel yet; reloading it once'); await reloadHumble(); reloaded = true; }
      await pause(3000);
    }
  }

  // ---------------------------------------------------------------- rebuild
  if (cmd.rebuild || !s.built) {
    if (cmd.rebuild) { await ctx.build(); ({id: ctx.id} = await driver.send('Extensions.loadUnpacked', {path: ctx.extension})); }
    // A profile that already knows this unpacked extension may run an older copy: reload from disk.
    await openPage(); await evaluate(s.page, 'chrome.runtime.reload(), true').catch(() => {}); await pause(2500);
    s.page = null; await openPage();
    say('running build: ' + await evaluate(s.page, 'chrome.runtime.getManifest().version_name'));
    // Nothing from an earlier run is resumed behind this run's back.
    const left = (await request('state')).items.filter(UNFINISHED);
    if (left.length) { await request('command', {action: 'cancel', ids: left.map(i => i.id)}); say(`cancelled ${left.length} unfinished queue entries left by an earlier run`); }
    s.built = true; s.humbleCurrent = false;
  }
  if (!await pageAlive()) await openPage();
  await waitForPanel();
  // The Humble tab's content script belongs to the extension copy loaded when the page opened.
  if (!s.humbleCurrent) { await reloadHumble(); await waitForPanel(); s.humbleCurrent = true; }
  say('Humble Library page is signed in and the validation panel is present.');

  if (!(await request('state')).experimental) {
    await evaluate(s.page, `document.getElementById('dl-enable').click(), true`, true);
    say('selected Allow downloads on the validation page');
  }
  for (let n = 0; n < 40 && !((await request('state')).providerTabs > 0); n++) await pause(500);
  assert((await request('state')).providerTabs > 0, 'a Humble tab is available for signing');

  const st0 = await request('state'), left = st0.items.filter(UNFINISHED);
  if (left.length) { await request('command', {action: 'cancel', ids: left.map(i => i.id)}); say(`cancelled ${left.length} unfinished queue entries`); }
  if (st0.blocked || st0.paused || cmd.resumeAll) { say('queue was held (' + (st0.blocked?.reason ?? (st0.paused ? 'paused' : 'requested')) + '); resuming it'); await request('command', {action: 'resume-all'}); }

  // ---------------------------------------------------------------- account scope
  let inventory = await request('inventory');
  if (!inventory.bound || cmd.sync) {
    const mode = cmd.sync ?? 'recent';
    say(`running the validation panel's ${mode === 'full' ? 'Sync full Library' : 'Check recent purchases'} (read-only)…`);
    await evaluate(ctx.humble, `(() => { const box = document.querySelector('.hcl-sync-confirm input[type=checkbox]'); if (box && !box.closest('label').hidden && !box.checked) box.click();
      document.querySelector('button[data-action=${mode === 'full' ? 'full' : 'refresh'}]').click(); return true; })()`);
    await pause(4000);
    const until = Date.now() + 30 * 60000;
    for (;;) {
      const v = await evaluate(ctx.humble, `({ busy: !document.querySelector('button[data-action=pause]')?.hidden, idle: document.querySelector('button[data-action=refresh]')?.hidden === false })`);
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
  const recent = list => [...list].sort((a, b) => String(b.purchasedAt ?? b.firstSeenAt ?? '').localeCompare(String(a.purchasedAt ?? a.firstSeenAt ?? '')));
  const results = {inspected: [], downloads: []};
  s.inspected ??= new Map();
  async function details(p) {
    if (s.inspected.has(p.purchaseId)) return s.inspected.get(p.purchaseId);
    const meta = await request('metadata', {purchaseId: p.purchaseId});
    let value = {meta, all: null, preferred: null};
    if (meta.ok) value = {meta, all: await request('plan', {purchaseIds: [p.purchaseId], policy: ALL}), preferred: await request('plan', {purchaseIds: [p.purchaseId], policy: PREFERRED})};
    if (meta.ok) s.inspected.set(p.purchaseId, value);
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
  // Plans are re-read for each choice, so a file downloaded earlier is no longer "new".
  async function choose(kind) {
    const want = WANT[kind]; assert(want, 'unknown kind ' + kind);
    const candidates = recent(inventory.purchases.filter(p => !want.type || p.contentTypes.includes(want.type))).slice(0, INSPECT);
    const limit = Math.min(MAX_FILE, BUDGET - ledger.bytes, ledger.files.some(f => f.contentType) ? Infinity : 50 * 1024 * 1024);
    let best = null; const smallest = {};
    for (const p of candidates) {
      const d = await details(p); if (!d.all) continue;
      const plan = await request('plan', {purchaseIds: [p.purchaseId], policy: ALL});
      for (const e of plan.entries) {
        if (kind === 'supplement' ? !e.supplemental : e.supplemental || e.contentType !== want.type || !want.formats.includes(e.format)) continue;
        if (e.expectedSize !== null && e.status === 'new') smallest[e.format] = Math.min(smallest[e.format] ?? Infinity, e.expectedSize);
        if (e.expectedSize === null || e.expectedSize > limit || e.status !== 'new') continue;
        if (!best || e.expectedSize < best.entry.expectedSize) best = {purchaseId: p.purchaseId, entry: e};
      }
      if (best) break;
    }
    if (!best) say(`smallest matching ${kind} file by format (MiB): ${JSON.stringify(Object.fromEntries(Object.entries(smallest).map(([k, v]) => [k, +(v / 1048576).toFixed(2)])))}`);
    return {best, limit};
  }
  async function download({purchaseId, entry}) {
    say(`downloading one ${entry.contentType} ${entry.format}${entry.supplemental ? ' supplement' : ''} file of ${(entry.expectedSize / 1048576).toFixed(2)} MiB (Humble's size)…`);
    const before = await folderBytes();
    // Earlier (cancelled) entries for the same file stay listed: follow only the new one.
    const earlier = new Set((await request('state')).items.filter(i => i.fileKey === entry.fileKey).map(i => i.id));
    const plan = await request('plan', {purchaseIds: [purchaseId], policy: ALL});
    const q = await request('enqueue', {purchaseIds: [purchaseId], policy: ALL, fileKeys: [entry.fileKey], stamp: plan.stamp});
    assert.equal(q.added, 1, 'exactly one file queued');
    const fresh = (await request('state')).items.filter(i => i.fileKey === entry.fileKey && !earlier.has(i.id));
    assert.equal(fresh.length, 1, 'one new queue entry'); const itemId = fresh[0].id;
    const until = Date.now() + 20 * 60000; let item;
    for (;;) {
      // Tripwire: anything beyond the one planned file stops every transfer at once.
      const now = await folderBytes();
      if (now.count > before.count + 1 || now.bytes > before.bytes + entry.expectedSize * 1.25 + 1048576) {
        await request('command', {action: 'pause-all'}).catch(() => {});
        const st = await request('state').catch(() => ({items: []}));
        await request('command', {action: 'cancel', ids: st.items.filter(UNFINISHED).map(i => i.id)}).catch(() => {});
        ledger.bytes += now.bytes - before.bytes; ledger.files.push({at: new Date().toISOString(), note: 'tripwire', bytes: now.bytes - before.bytes, files: now.count - before.count}); await saveLedger();
        throw Error(`tripwire: ${now.count - before.count} files, ${((now.bytes - before.bytes) / 1048576).toFixed(2)} MiB arrived for one planned file; queue paused and cancelled`);
      }
      item = (await request('state')).items.find(i => i.id === itemId);
      if (item?.state !== s.lastState) { say(`  queue entry: ${item?.state}${item?.error ? ' (' + item.error + ')' : ''}`); s.lastState = item?.state; }
      if (['completed', 'failed', 'unresolved', 'cancelled', 'needs-signin'].includes(item?.state)) break;
      if (Date.now() > until) throw Error('download did not finish: ' + item?.state);
      await pause(1000);
    }
    await pause(1500);
    const history = (await request('history')).find(h => h.fileKey === entry.fileKey);
    const browser = await evaluate(s.page, "chrome.downloads.search({ limit: 100, orderBy: ['-startTime'] }).then(list => list.filter(d => d.byExtensionId === chrome.runtime.id).map(d => ({ filename: d.filename, state: d.state, fileSize: d.fileSize, exists: d.exists, mime: d.mime, host: new URL(d.finalUrl || d.url).hostname })))");
    const target = (history?.intendedPath ?? entry.target).split('/'), name = target.at(-1), dot = name.lastIndexOf('.'), stem = dot > 0 ? name.slice(0, dot) : name;
    const folder = '/' + target.slice(0, -1).join('/') + '/';
    const mine = browser.filter(d => { const f = d.filename.replace(/\\/gu, '/'); return f.includes(folder) && f.split('/').at(-1).startsWith(stem); });
    const disk = mine[0] ? await stat(mine[0].filename).then(x => x.size, () => null) : null;
    const savedExt = mine[0] ? (mine[0].filename.match(/\.([A-Za-z0-9]{1,8})$/u)?.[1] ?? '').toLowerCase() : null;
    const after = await folderBytes(), arrived = after.bytes - before.bytes;
    const row = {contentType: entry.contentType, format: entry.format, savedExtension: savedExt, label: entry.label && /^(?:[A-Za-z0-9]{1,6}(?: \([A-Za-z0-9 ]{1,12}\))?|Supplements?)$/iu.test(entry.label) ? entry.label : '(label)', supplemental: entry.supplemental,
      state: item.state, error: item.error, attempts: item.attempts, expectedSize: entry.expectedSize, browserBytes: mine[0]?.fileSize ?? null, diskBytes: disk, filesArrived: after.count - before.count,
      sizeCheck: history?.sizeCheck ?? null, nameDiffers: history?.nameDiffers ?? null, actualNameMatchesStem: history?.actualName ? history.actualName.startsWith(stem) : null, evidence: history?.evidence ?? null, downloadHost: mine[0]?.host ?? null, mime: mine[0]?.mime ?? null};
    results.downloads.push(row); say('result: ' + JSON.stringify(row));
    if (arrived > 0 || item.state === 'completed') { ledger.bytes += Math.max(arrived, 0); ledger.files.push({at: new Date().toISOString(), contentType: entry.contentType, format: entry.format, bytes: Math.max(arrived, 0)}); await saveLedger(); }
    // Ten seconds later the engine must not have started it again.
    await pause(10000);
    const again = await folderBytes();
    assert.equal(again.count, after.count, 'no further copy appeared after completion');
    return row;
  }

  // Storage use by key family (prefix before the first ':'), as byte and key counts only.
  if (cmd.storageSurvey) {
    const survey = await evaluate(s.page, `(async () => {
      const out = {}; for (const area of ['local', 'session']) {
        const all = await chrome.storage[area].get(null), fam = {};
        for (const [k, v] of Object.entries(all)) { const f = k.split(':')[0]; const b = new TextEncoder().encode(k + JSON.stringify(v)).length; fam[f] = fam[f] ?? {keys: 0, bytes: 0, largest: 0}; fam[f].keys++; fam[f].bytes += b; fam[f].largest = Math.max(fam[f].largest, b); }
        out[area] = {bytesInUse: chrome.storage[area].getBytesInUse ? await chrome.storage[area].getBytesInUse(null) : null, families: fam};
      } return out; })()`);
    say('storage survey (byte counts by key family): ' + JSON.stringify(survey));
  }
  // Labels that are not a format name may be titles: only words from a fixed list are reported.
  if (cmd.labelSurvey) {
    const FORMAT = /^(?:pdf|epub|mobi|cbz|cbr|cb7|azw3?|kfx|mp3|m4a|m4b|flac|ogg|wav|aac|zip|rar|7z|txt|prc|djvu|lit|fb2|download|installer|64-bit|32-bit|deb|rpm|exe|dmg|apk|gmz|tar\.gz|mp4|mkv|avi)(?: \([A-Za-z0-9 .+-]{1,16}\))?$/iu;
    const WORDS = ['supplement', 'supplements', 'supplementary', 'supplemental', 'bonus', 'extra', 'extras', 'companion', 'material', 'materials', 'art', 'artbook', 'soundtrack', 'audio', 'video', 'guide', 'map', 'maps', 'wallpaper', 'wallpapers', 'download', 'part', 'disc', 'chapter', 'volume', 'book', 'comic', 'sample', 'readme', 'manual', 'installer', 'mp3', 'flac', 'zip', 'pdf', 'epub'];
    const tally = {formatLabels: 0, otherLabels: 0, noLabel: 0, words: {}, otherByTypeFormat: {}, supplementalFlagged: 0, purchases: s.inspected.size};
    for (const {all} of s.inspected.values()) for (const e of all?.entries ?? []) {
      if (e.supplemental) tally.supplementalFlagged++;
      if (!e.label) { tally.noLabel++; continue; }
      for (const w of new Set(e.label.toLowerCase().split(/[^a-z0-9]+/u))) if (WORDS.includes(w)) tally.words[w] = (tally.words[w] ?? 0) + 1;
      if (FORMAT.test(e.label.trim())) { tally.formatLabels++; continue; }
      tally.otherLabels++; const k = e.contentType + ':' + e.format; tally.otherByTypeFormat[k] = (tally.otherByTypeFormat[k] ?? 0) + 1;
    }
    say('label survey (fixed vocabulary only): ' + JSON.stringify(tally));
  }

  try {
    for (const kind of cmd.select ?? []) {
      const {best, limit} = await choose(kind);
      if (!best) { say(`no ${kind} file within ${(limit / 1048576).toFixed(1)} MiB among the ${INSPECT} most recent candidate purchases; not downloaded`); results.downloads.push({kind, state: 'not-selected'}); continue; }
      const row = await download(best);
      if (row.state !== 'completed') break;
    }
  } finally {
    const queue = await request('state').catch(() => null);
    if (queue) say(`queue: ${JSON.stringify(queue.items.reduce((o, i) => { o[i.state] = (o[i.state] ?? 0) + 1; return o; }, {}))}${queue.paused ? ' (paused)' : ''}${queue.blocked ? ' (held: ' + queue.blocked.reason + ')' : ''}`);
    const {report} = await request('diagnostics').catch(() => ({}));
    const stamp = new Date().toISOString().replace(/[:.]/gu, '-'), file = join(OUT, `live-results-${stamp}.json`);
    await writeFile(file, JSON.stringify({command: cmd, results, report: report ?? null}, null, 2));
    if (report) say(`signing host(s): ${JSON.stringify(report.provider?.signing?.map(x => x.shape?.hosts))}; stored links found: ${JSON.stringify(report.storage)}`);
    say(`sanitized results and compatibility report: ${file}`);
    say(`live downloads now: ${(ledger.bytes / 1048576).toFixed(1)} of ${BUDGET / 1048576} MiB used`);
  }
}
