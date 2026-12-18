// The background download service in Node: the real background scripts with a fake browser
// (storage, alarms, a recording downloads API, no Humble tabs) and the memory record store.
// Handlers are called through the message listener exactly as the Download Manager calls them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {copy, settle, fakeDownloads} from './download-fixture.mjs';

const ACCOUNT = '11111111-1111-4111-8111-111111111111', SCOPE = {principalId: 'principal-A', userId: 'hub-A'};
const FILES = ['library-entitlements.js', 'library-browser.js', 'download-store.js', 'download-paths.js', 'download-core.js', 'download-migrate.js', 'download-discovery.js', 'download-history.js', 'download-backup.js', 'campaign-index.js', 'campaign-dates.js', 'download-humble.js', 'download-background.js'];
const obs = (nativeId, title, parentId, parentTitle, formats) => ({scope: SCOPE, namespace: 'download_drm_free', nativeId, title, parentId, parentTitle, source: 'authenticated-humble-library',
  observedAt: '2026-11-01T00:00:00.000Z', firstObservedAt: '2026-11-01T00:00:00.000Z', delivery: {platforms: ['ebook'], formats},
  eligibility: {expired: false, preOrdered: false, outOfStock: false, redeemable: true, directRedeem: false, parentPreOrder: false, revoked: null, temporaryAccess: null, giftStatus: 'unassigned', parentType: 'bundle', integration: 'none', redemptionGroups: 'none',
    unavailableBefore: {state: 'none', value: null}, unavailableAfter: {state: 'none', value: null}, redeemedAt: {state: 'none', value: null}}});

// sources: file -> replacement text (negative controls run an altered copy of one module).
// state: extra saved library state (historical orders, titles) merged into the default.
// campaigns: rows of a synthetic campaign index in place of the packaged one (default: none).
// db: the memory store of an earlier instance (a restarted background keeps its records).
export async function background({sources = {}, state = {}, campaigns = [], downloadPermission = true, db: earlier = null} = {}) {
  sources = {'campaign-index.js': `globalThis.HumbleCampaignIndex = Object.freeze({format: 1, builtAt: '2026-12-01', observed: {all: [], live: []}, campaigns: ${JSON.stringify(campaigns)}});`, ...sources};
  let stored = {humbleAccountId: ACCOUNT, humbleProfileLabel: '', hclDownloadsExperimental: true,
    libraryEntitlements: {version: 1, scopes: [{...SCOPE, localAccountId: ACCOUNT, profileLabel: '', lastScan: null, sync: null,
      observations: [obs('item-1', 'Prose', 'purchase-1', 'Humble Book Bundle: Shelf', ['epub']), obs('item-2', 'Comic', 'purchase-1', 'Humble Book Bundle: Shelf', ['cbz']), obs('item-3', 'Later', 'purchase-2', 'Humble Book Bundle: Later', ['epub'])]}]}, ...state};
  const listeners = [], alarmListeners = [], downloads = fakeDownloads({extensionId: 'ext'});
  let alarm = null, handlesCleared = 0;
  const area = {get: async d => d === null ? copy(stored) : typeof d === 'string' ? {[d]: copy(stored[d])} : Array.isArray(d) ? Object.fromEntries(d.map(k => [k, copy(stored[k])])) : {...copy(d), ...Object.fromEntries(Object.keys(d).filter(k => k in stored).map(k => [k, copy(stored[k])]))},
    set: async patch => { stored = {...stored, ...copy(patch)}; }, remove: async keys => { for (const k of [].concat(keys)) delete stored[k]; }};
  const event = () => ({addListener: f => listeners.push(f)});
  const chrome = {runtime: {id: 'ext', getURL: p => 'chrome-extension://ext/' + p, getManifest: () => ({version: 'test'}), onMessage: {addListener: f => listeners.push(f)}, sendMessage: async () => null},
    storage: {local: area, session: {get: async d => ({...d}), set: async () => {}}, onChanged: event()}, alarms: {
      get: async () => alarm, create: (name, options) => { alarm = {name, scheduledTime: options.when, ...options}; },
      clear: async () => { alarm = null; }, onAlarm: {addListener: fn => alarmListeners.push(fn)}
    },
    permissions: {contains: async ({permissions}) => permissions.length === 1 && permissions[0] === 'downloads' && downloadPermission, onAdded: event(), onRemoved: event()}, tabs: {sendMessage: async () => { throw Error('no tab'); }}, downloads: {...downloads, onChanged: event(), show: () => {}}};
  const context = vm.createContext({console, URL, TextEncoder, TextDecoder, FormData, AbortSignal, Date, crypto: webcrypto, setTimeout, clearTimeout, structuredClone, chrome, navigator: {userAgent: 'Node'}});
  context.globalThis = context;
  for (const f of FILES) {
    vm.runInContext(sources[f] ?? fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8'), context, {filename: f});
    // The background opens the memory store in place of IndexedDB.
    if (f === 'download-store.js') { const S = context.LibraryDownloadStore, db = earlier ?? S.memory(); context.LibraryDownloadStore = {...S, indexedDB: async () => db, clearBackupHandles: async () => { handlesCleared++; }}; context.testDb = db; }
  }
  const service = await context.HumbleDownloadService.ready, db = context.testDb, D = context.LibraryDownloads;
  // Verified files, as discovery would admit them.
  const file = (n, itemId, purchaseId, name, size) => D.normalizeFile({fileKey: `humble:${itemId}:f${n}`, provider: 'humble', accountId: ACCOUNT, purchaseId, purchaseTitle: purchaseId === 'purchase-1' ? 'Humble Book Bundle: Shelf' : 'Humble Book Bundle: Later',
    itemId, itemTitle: itemId, contentType: 'book', format: name.split('.').pop(), label: 'EPUB', fileName: name, expectedSize: size, checksums: {md5: String(n).padStart(32, 'a')}, supplemental: false,
    observedAt: '2026-11-01T00:00:00.000Z', providerRef: {purchaseId, itemId, link: name, downloadKey: null, platform: 'ebook', ...SCOPE}});
  const files = [file(1, 'item-1', 'purchase-1', 'prose.epub', 100), file(2, 'item-2', 'purchase-1', 'comic.cbz', 200), file(3, 'item-3', 'purchase-2', 'later.epub', 300)];
  await db.tx(['files', 'purchases'], 'readwrite', async t => {
    for (const f of files) await t.put('files', {...f, itemVerifiedAt: f.observedAt, staleSince: null, firstListedAt: f.observedAt});
    for (const [id, items] of [['purchase-1', ['item-1', 'item-2']], ['purchase-2', ['item-3']]]) await t.put('purchases', {accountId: ACCOUNT, purchaseId: id, status: 'complete', order: 1, observedAt: '2026-11-01T00:00:00.000Z', items: items.map(i => ({itemId: i, resolution: 'verified', files: 1})), redeemElsewhere: 0, unparsed: 0});
  });
  const request = (op, data = {}) => new Promise((resolve, reject) => {
    let handled = false;
    for (const l of listeners) {
      const r = l({type: 'HCL_DL', op, ...data}, {id: 'ext', url: 'chrome-extension://ext/downloads.html'}, reply => { handled = true; reply.ok ? resolve(reply.result) : reject(Error(reply.error)); });
      if (r === true || handled) return;
    }
    if (!handled) reject(Error('no handler'));
  });
  return {listeners, request, db, files, engine: service.engine, discovery: service.discovery, downloads, D, context,
    get alarm() { return alarm; }, get handlesCleared() { return handlesCleared; },
    fireAlarm() { const previous = alarm; alarm = null; for (const fn of alarmListeners) fn(previous ?? {name: 'hcl-downloads'}); },
    setAccount: id => { stored.humbleAccountId = id; }};
}

const IDS = ['purchase-1', 'purchase-2'];
test('download account confirmation persists only for the matching saved binding and can be cleared', async () => {
  const b = await background(), H = b.context.HumbleDownloads, area = b.context.chrome.storage.local;
  await assert.rejects(b.request('confirm-provider-account', {expectedAccount: 'other', confirmed: true}), /account changed/u);
  assert.equal((await H.providerScope(area, ACCOUNT, SCOPE)).confirmed, undefined);
  await b.request('confirm-provider-account', {expectedAccount: ACCOUNT, confirmed: true});
  assert.equal((await H.providerScope(area, ACCOUNT, SCOPE)).confirmed, true);
  assert.equal((await H.providerScope(area, 'other', SCOPE)).confirmed, undefined);
  assert.equal((await H.providerScope(area, ACCOUNT, {...SCOPE, userId: 'changed'})).confirmed, undefined);
  await b.request('confirm-provider-account', {expectedAccount: ACCOUNT, confirmed: false});
  assert.equal((await H.providerScope(area, ACCOUNT, SCOPE)).confirmed, undefined);
});
test('an incremental plan’s review stamp covers its options: a different selection is refused', async () => {
  const b = await background();
  const plan = await b.request('plan', {purchaseIds: IDS, policy: {}, incremental: {include: ['new']}, expectedAccount: ACCOUNT});
  assert.deepEqual(copy(plan.entries.map(e => [e.fileName, e.status, e.include])), [['prose.epub', 'not-recorded', true], ['comic.cbz', 'not-recorded', true], ['later.epub', 'not-recorded', true]]);
  await assert.rejects(b.request('enqueue', {purchaseIds: IDS, policy: {}, incremental: {include: ['new', 'repair']}, fileKeys: [plan.entries[0].fileKey], stamp: plan.stamp, expectedAccount: ACCOUNT}), /Review a new plan/u);
  await assert.rejects(b.request('enqueue', {purchaseIds: IDS, policy: {}, fileKeys: [plan.entries[0].fileKey], stamp: plan.stamp, expectedAccount: ACCOUNT}), /Review a new plan/u, 'nor as an ordinary plan');
  const ok = await b.request('enqueue', {purchaseIds: IDS, policy: {}, incremental: {include: ['new']}, fileKeys: [plan.entries[0].fileKey], stamp: plan.stamp, expectedAccount: ACCOUNT});
  assert.equal(ok.added, 1);
});
test('negative control: without the options in the review stamp, a plan reviewed for one selection is accepted for another', async () => {
  const source = fs.readFileSync(new URL('../download-background.js', import.meta.url), 'utf8'), from = 'incremental ? JSON.stringify(incremental) : null, rows.map(';
  assert.equal(source.split(from).length, 2);
  const b = await background({sources: {'download-background.js': source.replace(from, 'null, rows.map(')}});
  const plan = await b.request('plan', {purchaseIds: IDS, policy: {}, incremental: {include: ['new'], locationId: 'nowhere'}, expectedAccount: ACCOUNT});
  const r = await b.request('enqueue', {purchaseIds: IDS, policy: {}, incremental: {include: ['new']}, fileKeys: [plan.entries[0].fileKey], stamp: plan.stamp, expectedAccount: ACCOUNT});
  assert.equal(r.added, 1, 'the safeguard is what refused it');
});
async function exported(b) { return (await b.request('history-export', {expectedAccount: ACCOUNT})).manifest; }
test('importing history never queues, never releases held work, and adds no file that is not verified here', async () => {
  const b = await background();
  const plan = await b.request('plan', {purchaseIds: IDS, policy: {}, expectedAccount: ACCOUNT});
  const queued = await b.request('enqueue', {purchaseIds: IDS, policy: {}, fileKeys: [plan.entries[0].fileKey], stamp: plan.stamp, expectedAccount: ACCOUNT}); await settle();
  await b.engine.sessionCommand('hold', queued.sessionId); await settle();
  const before = copy(await b.request('sessions'));
  const m = await exported(b);
  m.source = {id: '99999999-0000-4000-8000-000000000000'};
  m.records = [...b.files.map(f => ({fileKey: f.fileKey, fileName: f.fileName, expectedSize: f.expectedSize, checksums: f.checksums, completion: {evidence: 'browser-reported-complete', completedAt: '2026-01-01T00:00:00.000Z', sizeCheck: 'matches-expected'}, verifications: []})),
    {fileKey: 'humble:unknown-item:f9', fileName: 'unlisted.epub', expectedSize: 5, checksums: {}, completion: {evidence: 'browser-reported-complete', completedAt: '2026-01-01T00:00:00.000Z'}, verifications: []}];
  const r = await b.request('history-import', {text: JSON.stringify(m), apply: true, expectedAccount: ACCOUNT});
  assert.equal(r.applied, 4); assert.equal(r.counts.unmatched, 1);
  assert.deepEqual(copy(await b.request('sessions')), before, 'held work stays held'); await settle();
  assert.equal(b.downloads.calls.filter(c => c.op === 'download').length, 0, 'nothing was started');
  const after = await b.request('plan', {purchaseIds: IDS, policy: {}, incremental: {include: ['new']}, expectedAccount: ACCOUNT});
  assert(!after.entries.some(e => e.fileName === 'unlisted.epub'), 'an imported record is never a file to download');
  assert.deepEqual(copy(after.entries.map(e => [e.fileName, e.status])), [['prose.epub', 'queued'], ['comic.cbz', 'needs-verification'], ['later.epub', 'needs-verification']]);
});
test('history from another account is refused, even with exactly this account’s files; browser IDs are never kept', async () => {
  const b = await background(), m = await exported(b);
  const foreign = {...m, account: {digest: 'f'.repeat(64)}, records: [{fileKey: 'humble:x:1', fileName: 'x.epub', expectedSize: 1, checksums: {}, completion: {evidence: 'browser-reported-complete', completedAt: '2026-01-01T00:00:00.000Z'}, downloadId: 1, verifications: []}]};
  await assert.rejects(b.request('history-import', {text: JSON.stringify(foreign), apply: true, expectedAccount: ACCOUNT}), /another Humble account/u);
  // Another account that owns the same bundle: identical files, sizes and checksums, with completions.
  const twin = {...m, account: {digest: 'e'.repeat(64)}, source: {id: '88888888-0000-4000-8000-000000000000'},
    records: b.files.map(f => ({fileKey: f.fileKey, fileName: f.fileName, expectedSize: f.expectedSize, checksums: f.checksums, completion: {evidence: 'browser-reported-complete', completedAt: '2026-01-01T00:00:00.000Z'}, downloadId: 7, verifications: [{location: 'Elsewhere', state: 'located', relativePath: 'x/' + f.fileName, size: 'match', checksum: {algorithm: 'md5', result: 'match'}, observedAt: '2026-01-01T00:00:00.000Z'}]}))};
  const preview = await b.request('history-import', {text: JSON.stringify(twin), expectedAccount: ACCOUNT});
  assert.equal(preview.association, 'other-account'); assert.equal(preview.overlap.agree, b.files.length);
  await assert.rejects(b.request('history-import', {text: JSON.stringify(twin), apply: true, confirmAssociation: true, expectedAccount: ACCOUNT}), /another Humble account/u);
  assert.equal(b.db.snapshot().imports?.length ?? 0, 0, 'nothing was imported');
  const plan = await b.request('plan', {purchaseIds: IDS, policy: {}, incremental: {include: ['new', 'repair'], trustImported: true}, expectedAccount: ACCOUNT});
  assert(plan.entries.every(e => e.status === 'not-recorded'), 'no file counts as downloaded: ' + JSON.stringify(copy(plan.entries.map(e => e.status))));
  assert.equal(b.downloads.calls.filter(c => c.op === 'download').length, 0, 'nothing was started');
  // Same account from another installation: imported, and its browser IDs are not kept.
  const own = {...twin, account: m.account};
  await b.request('history-import', {text: JSON.stringify(own), apply: true, expectedAccount: ACCOUNT});
  const stored = JSON.stringify(b.db.snapshot().imports);
  assert(stored.length > 2 && !stored.includes('downloadId'), 'no browser download ID was stored');
});
test('checksum results are recorded only against the current provider checksum and only reused within one selection', async () => {
  const b = await background(), [f] = b.files, location = await b.request('backup-location-save', {label: 'Primary Backup', rootName: 'B'});
  const row = (extra = {}) => ({fileKey: f.fileKey, state: 'located', reason: 'expected-path', match: 'expected-path', relativePath: 'B/x/' + f.fileName, localSize: f.expectedSize, localModified: 1700000000000, size: 'match',
    checksum: {algorithm: 'md5', result: 'match', expected: f.checksums.md5}, method: 'fresh', ...extra});
  const apply = (selection, extra) => b.request('backup-apply', {locationId: location.id, selection, results: [row(extra)], expectedAccount: ACCOUNT});
  const stored = async () => (await b.request('backup-expected', {locationId: location.id, page: 0, expectedAccount: ACCOUNT})).files.find(x => x.fileKey === f.fileKey).previous;
  const A = {key: 'selection-A-0001', continuity: 'same-handle'};
  // A stale provider checksum (the file changed at the provider after the comparison).
  await apply(A, {checksum: {algorithm: 'md5', result: 'match', expected: 'f'.repeat(32)}});
  assert.equal(await stored(), null, 'a result against a checksum Humble no longer lists is not recorded');
  await apply(A);
  let v = await stored();
  assert.equal(v.checksum.result, 'match'); assert.equal(v.method, 'fresh'); assert.equal(v.selectionKey, A.key); assert.equal(v.continuity, 'same-handle');
  // Reuse continues an earlier match of the same selection, same path, size and time only.
  await apply(A, {method: 'reused'}); assert.equal((await stored()).method, 'reused');
  for (const [selection, extra, why] of [[{key: 'selection-B-0001', continuity: 'same-handle'}, {}, 'another selection'], [{key: A.key, continuity: 'unknown'}, {}, 'continuity not established'],
    [A, {localModified: 1700000001000}, 'another modification time'], [A, {localSize: f.expectedSize + 1}, 'another size'], [null, {}, 'no selection']]) {
    await apply(A);
    await apply(selection, {method: 'reused', ...extra});
    v = await stored();
    assert.equal(v.checksum, null, why); assert.equal(v.earlier?.expected, f.checksums.md5, why + ': the earlier match stays earlier evidence');
  }
  // Earlier evidence is reported apart from results of the latest check.
  const s = await b.request('backup-summary', {locationId: location.id, expectedAccount: ACCOUNT});
  assert.equal(s.evidence.checksumVerified, 0); assert.equal(s.evidence.checksumEarlierOnly, 1);
  await apply(A); const s2 = await b.request('backup-summary', {locationId: location.id, expectedAccount: ACCOUNT});
  assert.deepEqual([s2.evidence.checksumVerified, s2.evidence.checksumFresh, s2.evidence.checksumReused, s2.evidence.checksumEarlierOnly], [1, 1, 0, 0]);
});
test('negative control: without corroboration, a foreign account’s history would be admitted', async () => {
  const source = fs.readFileSync(new URL('../download-history.js', import.meta.url), 'utf8'), from = "if (manifest.accountDigest === accountDigest) return";
  assert.equal(source.split(from).length, 2);
  const b = await background({sources: {'download-history.js': source.replace(from, 'if (true) return')}}), m = await exported(b);
  const foreign = {...m, account: {digest: 'f'.repeat(64)}, records: [{fileKey: 'humble:x:1', fileName: 'x.epub', expectedSize: 1, checksums: {}, completion: null, verifications: []}]};
  assert.equal((await b.request('history-import', {text: JSON.stringify(foreign), apply: true, expectedAccount: ACCOUNT})).applied, 1, 'the association check is what refuses it');
});
test('verification results are accepted only for this account’s files, with safe paths and published checksums', async () => {
  const b = await background(), [prose] = b.files;
  const loc = await b.request('backup-location-save', {label: 'Drive', rootName: 'Backup'});
  const r = await b.request('backup-apply', {locationId: loc.id, expectedAccount: ACCOUNT, results: [
    {fileKey: prose.fileKey, state: 'located', relativePath: 'Backup/prose.epub', size: 'match', checksum: {algorithm: 'md5', result: 'match', expected: prose.checksums.md5}},
    {fileKey: b.files[1].fileKey, state: 'located', relativePath: 'Backup/comic.cbz', checksum: {algorithm: 'md5', result: 'match'}},
    {fileKey: 'humble:other-account:f1', state: 'located', relativePath: 'Backup/x.epub'},
    {fileKey: b.files[1].fileKey, state: 'located', relativePath: '../outside/comic.cbz'},
    {fileKey: b.files[2].fileKey, state: 'located', relativePath: 'Backup/later.epub', checksum: {algorithm: 'sha1', result: 'match'}},
    {fileKey: b.files[2].fileKey, state: 'present-everywhere'}]});
  assert.equal(r.written, 1);
  b.setAccount('22222222-2222-4222-8222-222222222222');
  await assert.rejects(b.request('backup-apply', {locationId: loc.id, expectedAccount: ACCOUNT, results: []}), /account changed/u);
});
test('a check of a location never counts for another location', async () => {
  const b = await background(), [prose] = b.files;
  const a = await b.request('backup-location-save', {label: 'Drive A'}), c = await b.request('backup-location-save', {label: 'Drive B'});
  await b.request('backup-apply', {locationId: a.id, expectedAccount: ACCOUNT, results: [{fileKey: prose.fileKey, state: 'located', relativePath: 'A/prose.epub', size: 'match'}], check: {id: 'check-a', complete: true}});
  await b.request('backup-apply', {locationId: c.id, expectedAccount: ACCOUNT, results: [{fileKey: prose.fileKey, state: 'missing', coverage: 'confirmed'}], check: {id: 'check-b', complete: true}});
  const cat = async id => (await b.request('plan', {purchaseIds: IDS, policy: {}, incremental: {locationId: id, include: ['new', 'repair']}, expectedAccount: ACCOUNT})).entries.find(e => e.fileName === 'prose.epub').status;
  assert.equal(await cat(a.id), 'satisfied'); assert.equal(await cat(c.id), 'not-recorded', 'never downloaded here, so not a repair, and not present on drive B');
});

// Negative controls for the verification and history safeguards: each is removed from a copy of
// the background, and the scenario it protects must then go wrong.
function withoutSafeguard(from, to) {
  const source = fs.readFileSync(new URL('../download-background.js', import.meta.url), 'utf8');
  assert.equal(source.split(from).length, 2, 'the safeguard exists once: ' + from.slice(0, 60));
  return background({sources: {'download-background.js': source.replace(from, () => to)}});
}
const verifiedRow = (f, extra = {}) => ({fileKey: f.fileKey, state: 'located', reason: 'expected-path', match: 'expected-path', relativePath: 'B/x/' + f.fileName, localSize: f.expectedSize, localModified: 1700000000000, size: 'match',
  checksum: {algorithm: 'md5', result: 'match', expected: f.checksums.md5}, method: 'fresh', ...extra});
test('explicit backup acceptance remains scoped to the checked bytes and advertised version', async () => {
  const b = await background(), [f,, other] = b.files;
  const a = (await b.request('backup-location-save', {label: 'Drive A'})).id, z = (await b.request('backup-location-save', {label: 'Drive Z'})).id;
  const relativePath = 'B/x/prose.epub', digest = {algorithm: 'md5', value: 'c'.repeat(32)};
  const evidence = (file = f, extra = {}) => verifiedRow(file, {relativePath, state: 'mismatch', providerVersion: b.D.advertisedVersion(file), checksum: {algorithm: 'md5', result: 'mismatch', expected: file.checksums.md5}, observedChecksum: digest, ...extra});
  const apply = (locationId, ...results) => b.request('backup-apply', {locationId, results, expectedAccount: ACCOUNT});
  const plan = async (locationId, fileKey = f.fileKey) => (await b.request('plan', {purchaseIds: IDS, policy: {}, incremental: {locationId, include: ['replace']}, expectedAccount: ACCOUNT})).entries.find(e => e.fileKey === fileKey);
  await apply(a, evidence());
  assert.equal((await plan(a)).status, 'differs');
  await apply(a, evidence(f, {keepInspected: true}), evidence(other));
  await apply(z, evidence());
  const accepted = await plan(a);
  assert.deepEqual([accepted.status, accepted.include, accepted.selectable, accepted.newCopy], ['accepted-copy', false, true, true]);
  assert.equal((await plan(a, other.fileKey)).status, 'differs');
  assert.equal((await plan(z)).status, 'differs');
  const exportText = JSON.stringify((await b.request('history-export', {expectedAccount: ACCOUNT})).manifest);
  assert.match(exportText, /userAcceptedAt/u);
  assert(!exportText.includes(digest.value), 'portable history carries the decision, without local acceptance authority');
  await apply(a, evidence(f, {checksum: null, observedChecksum: null}));
  assert.equal((await plan(a)).status, 'uncertain');
  const unchecked = (await b.request('backup-expected', {locationId: a, page: 0, expectedAccount: ACCOUNT})).files.find(x => x.fileKey === f.fileKey).previous;
  assert.equal(unchecked.checksum, null, 'Quick cannot claim a current checksum comparison');
  assert.deepEqual(JSON.parse(JSON.stringify(unchecked.acceptedCopy.verification)), {state: 'mismatch', size: 'match', checksum: evidence().checksum});
  await apply(a, evidence());
  assert.equal((await plan(a)).status, 'accepted-copy');
  await apply(a, evidence(f, {observedChecksum: {algorithm: 'md5', value: 'd'.repeat(32)}}));
  await apply(a, evidence());
  assert.equal((await plan(a)).status, 'differs', 'a same-size content change invalidates the acceptance');
  await apply(a, evidence(f, {keepInspected: true}));
  await b.db.tx(['files'], 'readwrite', async t => { const row = await t.get('files', [ACCOUNT, f.fileKey]); await t.put('files', {...row, checksums: {...row.checksums, sha1: 'e'.repeat(40)}}); });
  assert.equal((await plan(a)).status, 'differs', 'changing even the secondary provider digest expires acceptance');
  await assert.rejects(apply(a, evidence(f, {keepInspected: true})), /file information changed/u);
  await b.request('backup-location-remove', {id: a, expectedAccount: ACCOUNT});
  await assert.rejects(b.request('backup-location-save', {id: a, label: 'Drive A'}), /removed/u);
  assert.equal((await plan(z)).status, 'differs');
});
test('negative control: without the continuity check, a reuse claim from another folder selection would be recorded as verified', async () => {
  const b = await withoutSafeguard("if (method === 'reused' && !(continuous && prior?.selectionKey === selection.key", "if (method === 'reused' && false && !(continuous && prior?.selectionKey === selection.key"), [f] = b.files;
  const loc = await b.request('backup-location-save', {label: 'Primary Backup', rootName: 'B'});
  await b.request('backup-apply', {locationId: loc.id, selection: {key: 'drive-A-0001', continuity: 'same-handle'}, results: [verifiedRow(f)], expectedAccount: ACCOUNT});
  await b.request('backup-apply', {locationId: loc.id, selection: {key: 'drive-B-0001', continuity: 'different'}, results: [verifiedRow(f, {method: 'reused'})], expectedAccount: ACCOUNT});
  const v = (await b.request('backup-expected', {locationId: loc.id, page: 0, expectedAccount: ACCOUNT})).files.find(x => x.fileKey === f.fileKey).previous;
  assert.equal(v.checksum?.result, 'match', 'the continuity check is what refuses it');
});
test('negative control: without the provider checksum comparison, a result for an older file version would be recorded', async () => {
  const b = await withoutSafeguard("if (r.checksum != null && !(current && ['match', 'mismatch'].includes(r.checksum.result) && typeof r.checksum.expected === 'string' && r.checksum.expected.toLowerCase() === current)) continue;", ''), [f] = b.files;
  const loc = await b.request('backup-location-save', {label: 'Primary Backup', rootName: 'B'});
  await b.request('backup-apply', {locationId: loc.id, selection: {key: 'drive-A-0001', continuity: 'same-handle'}, results: [verifiedRow(f, {checksum: {algorithm: 'md5', result: 'match', expected: 'f'.repeat(32)}})], expectedAccount: ACCOUNT});
  const v = (await b.request('backup-expected', {locationId: loc.id, page: 0, expectedAccount: ACCOUNT})).files.find(x => x.fileKey === f.fileKey).previous;
  assert.equal(v?.checksum?.result, 'match', 'the comparison is what refuses it');
});
test('negative control: without the account check, another account’s history would suppress downloads', async () => {
  const b = await withoutSafeguard("if (association.status !== 'same-account') throw Error('This history belongs to another Humble account. It was not imported.');", ''), m = await exported(b);
  const twin = {...m, account: {digest: 'e'.repeat(64)}, source: {id: '88888888-0000-4000-8000-000000000000'},
    records: b.files.map(f => ({fileKey: f.fileKey, fileName: f.fileName, expectedSize: f.expectedSize, checksums: f.checksums, completion: {evidence: 'browser-reported-complete', completedAt: '2026-01-01T00:00:00.000Z'}, verifications: []}))};
  await b.request('history-import', {text: JSON.stringify(twin), apply: true, expectedAccount: ACCOUNT});
  // Stored as another account's history: the categories ignore it even without the import check.
  const plan = await b.request('plan', {purchaseIds: IDS, policy: {}, incremental: {include: ['new'], trustImported: true}, expectedAccount: ACCOUNT});
  assert(plan.entries.every(e => e.status === 'not-recorded'), 'only same-account history counts: ' + JSON.stringify(copy(plan.entries.map(e => e.status))));
  // With the category filter removed as well, it would count as this account's downloads.
  const source = fs.readFileSync(new URL('../download-background.js', import.meta.url), 'utf8');
  const both = await background({sources: {'download-background.js': source.replace("if (association.status !== 'same-account') throw Error('This history belongs to another Humble account. It was not imported.');", '').replace(".filter(i => i.association === 'same-account')", '')}});
  await both.request('history-import', {text: JSON.stringify({...twin, account: {digest: 'e'.repeat(64)}}), apply: true, expectedAccount: ACCOUNT});
  const suppressed = await both.request('plan', {purchaseIds: IDS, policy: {}, incremental: {include: ['new'], trustImported: true}, expectedAccount: ACCOUNT});
  assert(suppressed.entries.some(e => e.status === 'satisfied-imported'), 'both checks are what keep it out');
});

// A reviewed plan stays valid only while everything that shaped it is unchanged: evidence of the
// checked location, the location chosen, provider file facts, format and folder preferences, the
// account and imported history. A stale plan is refused, never widened.
test('a reviewed incremental plan is refused after any input that shaped it changes', async () => {
  const cases = {
    'verification evidence changed (another tab saved a check)': async (b, loc) => { await b.request('backup-apply', {locationId: loc, results: [{fileKey: b.files[0].fileKey, state: 'located', relativePath: 'B/prose.epub', size: 'match'}], expectedAccount: ACCOUNT}); },
    'another folder checked under the location (reassociation)': async (b, loc) => { await b.request('backup-apply', {locationId: loc, selection: {key: 'drive-B-0001', continuity: 'different'}, results: [{fileKey: b.files[1].fileKey, state: 'mismatch', relativePath: 'B/comic.cbz', size: 'mismatch'}], expectedAccount: ACCOUNT}); },
    'provider file facts changed': async b => { await b.db.tx(['files'], 'readwrite', async t => { const r = await t.get('files', [ACCOUNT, b.files[2].fileKey]); await t.put('files', {...r, expectedSize: 999, checksums: {md5: 'c'.repeat(32)}}); }); },
    // A preference change that leaves the plan identical keeps it valid; one that changes it does not.
    'format preferences changed': async b => { await b.request('policy-set', {formats: {mode: 'selected', selectedFormats: ['cbz']}, expectedAccount: ACCOUNT}); },
    'folder organization changed': async b => { await b.request('policy-set', {organization: {preset: 'reference-compatible'}, expectedAccount: ACCOUNT}); },
    'history imported': async b => { const m = await exported(b); m.source = {id: '77777777-0000-4000-8000-000000000000'}; m.records = [{fileKey: b.files[2].fileKey, fileName: b.files[2].fileName, expectedSize: b.files[2].expectedSize, checksums: b.files[2].checksums, completion: {evidence: 'browser-reported-complete', completedAt: '2026-01-01T00:00:00.000Z'}, verifications: []}]; await b.request('history-import', {text: JSON.stringify(m), apply: true, expectedAccount: ACCOUNT}); }
  };
  for (const [name, change] of Object.entries(cases)) {
    const b = await background(), loc = (await b.request('backup-location-save', {label: 'Primary Backup', rootName: 'B'})).id;
    await b.request('backup-apply', {locationId: loc, results: [{fileKey: b.files[0].fileKey, state: 'missing', coverage: 'confirmed'}], expectedAccount: ACCOUNT});
    const incremental = {locationId: loc, include: ['new', 'repair']};
    const plan = await b.request('plan', {purchaseIds: IDS, policy: {}, incremental, expectedAccount: ACCOUNT});
    const keys = plan.entries.filter(e => e.include).map(e => e.fileKey);
    assert(keys.length > 0, name);
    await change(b, loc);
    await assert.rejects(b.request('enqueue', {purchaseIds: IDS, policy: {}, incremental, fileKeys: keys, stamp: plan.stamp, expectedAccount: ACCOUNT}), /Review a new plan/u, name);
    assert.equal(b.downloads.calls.filter(c => c.op === 'download').length, 0, name + ': nothing started');
  }
  // Another location, and another account.
  const b = await background(), loc = (await b.request('backup-location-save', {label: 'Primary Backup', rootName: 'B'})).id, other = (await b.request('backup-location-save', {label: 'Second', rootName: 'C'})).id;
  const plan = await b.request('plan', {purchaseIds: IDS, policy: {}, incremental: {locationId: loc, include: ['new']}, expectedAccount: ACCOUNT}), keys = plan.entries.filter(e => e.include).map(e => e.fileKey);
  await assert.rejects(b.request('enqueue', {purchaseIds: IDS, policy: {}, incremental: {locationId: other, include: ['new']}, fileKeys: keys, stamp: plan.stamp, expectedAccount: ACCOUNT}), /Review a new plan/u, 'another location');
  b.setAccount('22222222-2222-4222-8222-222222222222');
  await assert.rejects(b.request('enqueue', {purchaseIds: IDS, policy: {}, incremental: {locationId: loc, include: ['new']}, fileKeys: keys, stamp: plan.stamp, expectedAccount: ACCOUNT}), /account|Sync/u, 'another account');
});
test('a valid reviewed plan never queues files it did not offer', async () => {
  const b = await background(), loc = (await b.request('backup-location-save', {label: 'Primary Backup', rootName: 'B'})).id;
  await b.request('backup-apply', {locationId: loc, results: [{fileKey: b.files[0].fileKey, state: 'located', relativePath: 'B/prose.epub', size: 'match'}], expectedAccount: ACCOUNT});
  const incremental = {locationId: loc, include: ['new']}, plan = await b.request('plan', {purchaseIds: IDS, policy: {}, incremental, expectedAccount: ACCOUNT});
  const satisfied = plan.entries.find(e => e.fileKey === b.files[0].fileKey);
  assert.equal(satisfied.status, 'satisfied'); assert.equal(satisfied.selectable, false);
  await assert.rejects(b.request('enqueue', {purchaseIds: IDS, policy: {}, incremental, fileKeys: [satisfied.fileKey], stamp: plan.stamp, expectedAccount: ACCOUNT}), /no longer available/u, 'a file in the backup is not offered');
  await assert.rejects(b.request('enqueue', {purchaseIds: IDS, policy: {}, incremental, fileKeys: ['humble:not-in-plan:f1'], stamp: plan.stamp, expectedAccount: ACCOUNT}), /no longer available/u, 'a file outside the plan');
  const ok = await b.request('enqueue', {purchaseIds: IDS, policy: {}, incremental, fileKeys: plan.entries.filter(e => e.selectable).map(e => e.fileKey), stamp: plan.stamp, expectedAccount: ACCOUNT});
  assert.equal(ok.added, 2);
  // A second submission of the same plan adds nothing: the files are queued now, so it is stale.
  await assert.rejects(b.request('enqueue', {purchaseIds: IDS, policy: {}, incremental, fileKeys: plan.entries.filter(e => e.selectable).map(e => e.fileKey), stamp: plan.stamp, expectedAccount: ACCOUNT}), /Review a new plan/u);
});

// An explicit new copy is reviewed against the history it was planned from: once that copy has
// finished, the same reviewed plan (submitted again, for example from another page) is stale.
async function replayAfterCompletion(b) {
  const [f] = b.files, done = at => b.db.tx(['history'], 'readwrite', t => t.put('history', {accountId: ACCOUNT, fileKey: f.fileKey, purchaseId: f.purchaseId, intendedPath: 'Humble Library/x/' + f.fileName, intendedName: f.fileName, actualName: f.fileName, completedAt: at, evidence: 'browser-reported-complete', sizeCheck: 'matches-expected'}));
  await done('2026-11-02T00:00:00.000Z');
  const ask = {purchaseIds: IDS, policy: {redownload: true}, expectedAccount: ACCOUNT}, plan = await b.request('plan', ask);
  assert.equal(plan.entries.find(e => e.fileKey === f.fileKey).selectable, true);
  await done('2026-11-03T00:00:00.000Z');
  return b.request('enqueue', {...ask, fileKeys: [f.fileKey], stamp: plan.stamp}).then(r => r.added, e => e.message);
}
test('a reviewed new-copy plan is stale once another copy of the file has finished', async () => {
  assert.match(String(await replayAfterCompletion(await background())), /Review a new plan/u);
});
test('negative control: without the latest completion in the review stamp, a finished new-copy plan would run again', async () => {
  const source = fs.readFileSync(new URL('../download-background.js', import.meta.url), 'utf8'), from = 'e.newCopy ?? null, history.get(e.file.fileKey)?.completedAt ?? null];';
  assert.equal(source.split(from).length, 2);
  assert.equal(await replayAfterCompletion(await background({sources: {'download-background.js': source.replace(from, 'e.newCopy ?? null];')}})), 1);
});

// Large selections read each store once instead of once per file: the same scenario through both
// paths (the bulk path forced by lowering its threshold in a copy) gives the same plans and summaries.
test('bulk evidence reads give the same plans and summaries as per-file reads', async () => {
  const outcome = async sources => {
    const b = await background({sources}), [a, c, d] = b.files, loc = (await b.request('backup-location-save', {label: 'Primary Backup', rootName: 'B'})).id;
    await b.request('backup-apply', {locationId: loc, results: [{fileKey: a.fileKey, state: 'located', relativePath: 'B/x/' + a.fileName, size: 'match'}, {fileKey: c.fileKey, state: 'missing', coverage: 'confirmed'}], expectedAccount: ACCOUNT});
    await b.db.tx(['history', 'queue', 'imports'], 'readwrite', async t => {
      await t.put('history', {accountId: ACCOUNT, fileKey: c.fileKey, purchaseId: c.purchaseId, intendedPath: 'x/' + c.fileName, intendedName: c.fileName, actualName: c.fileName, completedAt: '2026-11-02T00:00:00.000Z', evidence: 'browser-reported-complete'});
      await t.put('queue', {id: 'q-failed', accountId: ACCOUNT, fileKey: d.fileKey, state: 'failed', seq: 1, sessionId: 's', file: d, downloadId: null});
      await t.put('imports', {accountId: ACCOUNT, fileKey: d.fileKey, sourceId: 'src-1', association: 'same-account', conflict: null, record: {fileKey: d.fileKey, completion: {evidence: 'browser-reported-complete', completedAt: '2026-01-01T00:00:00.000Z'}}});
      await t.put('imports', {accountId: ACCOUNT, fileKey: a.fileKey, sourceId: 'src-2', association: 'other-account', conflict: null, record: {fileKey: a.fileKey}});
    });
    const out = [];
    for (const incremental of [{include: ['new', 'repair', 'retry']}, {locationId: loc, include: ['new', 'repair', 'retry'], trustImported: true}]) {
      const plan = await b.request('plan', {purchaseIds: IDS, policy: {}, incremental, expectedAccount: ACCOUNT});
      out.push(plan.entries.map(e => [e.fileName, e.status, e.include, e.selectable]));
    }
    out.push((await b.request('backup-summary', {locationId: loc, trustImported: true, expectedAccount: ACCOUNT})).categories);
    out.push([...(await b.engine.historyFor(ACCOUNT, b.files.map(x => x.fileKey))).keys()], [...await b.engine.openFor(ACCOUNT, b.files.map(x => x.fileKey))]);
    return JSON.stringify(out);
  };
  const read = name => fs.readFileSync(new URL('../' + name, import.meta.url), 'utf8');
  const core = read('download-core.js'), bg = read('download-background.js');
  assert.equal(core.split('const MANY = 200;').length, 2); assert.equal(bg.split('const bulk = keys.length > 200,').length, 2);
  const perFile = await outcome({}), bulk = await outcome({'download-core.js': core.replace('const MANY = 200;', 'const MANY = 0;'), 'download-background.js': bg.replace('const bulk = keys.length > 200,', 'const bulk = keys.length > 0,')});
  assert.equal(bulk, perFile);
  assert(['satisfied', 'missing', 'needs-verification', 'not-recorded'].every(c => perFile.includes(c)), perFile);
});

// ------------------------------------------------------------ Phase 6B.1: coverage, kept folders, dates
test('a missing result is saved only inside coverage the person confirmed', async () => {
  const b = await background(), loc = (await b.request('backup-location-save', {label: 'Drive', rootName: 'Drive'})).id, [a, c] = b.files;
  const r = await b.request('backup-apply', {locationId: loc, expectedAccount: ACCOUNT, results: [{fileKey: a.fileKey, state: 'missing'}, {fileKey: c.fileKey, state: 'missing', coverage: 'confirmed'}],
    check: {id: 'check-1', complete: true, coverage: {mode: 'categories', categories: [c.contentType, 'Bad Value'], formats: 'all'}}});
  assert.equal(r.written, 1, 'the unconfirmed missing result is not recorded');
  const v = await b.db.tx(['verifications', 'checks'], 'readonly', async t => ({a: await t.get('verifications', [ACCOUNT, loc, a.fileKey]), c: await t.get('verifications', [ACCOUNT, loc, c.fileKey]), check: await t.get('checks', 'check-1')}));
  assert.equal(v.a, undefined); assert.equal(v.c.coverage, 'confirmed');
  assert.deepEqual(copy(v.check.coverage), {mode: 'categories', categories: [c.contentType], formats: 'all'});
  const contradiction = await b.request('backup-apply', {locationId: loc, expectedAccount: ACCOUNT,
    checkId: 'other-check', coverage: {mode: 'partial'}, results: [{fileKey: a.fileKey, state: 'missing', coverage: 'confirmed'}]});
  assert.equal(contradiction.written, 0, 'a partial save cannot persist a contradictory absence');
  // Negative control: without the check, an inferred absence would be saved as missing.
  const source = fs.readFileSync(new URL('../download-background.js', import.meta.url), 'utf8'), from = "if (r.state === 'missing' && r.coverage !== 'confirmed') continue;";
  assert.equal(source.split(from).length, 2);
  const broken = await background({sources: {'download-background.js': source.replace(from, '')}}), loc2 = (await broken.request('backup-location-save', {label: 'Drive', rootName: 'Drive'})).id;
  assert.equal((await broken.request('backup-apply', {locationId: loc2, expectedAccount: ACCOUNT, results: [{fileKey: broken.files[0].fileKey, state: 'missing'}]})).written, 1);
});
test('an older missing result without confirmed coverage never makes a repair', async () => {
  const b = await background(), loc = (await b.request('backup-location-save', {label: 'Drive', rootName: 'Drive'})).id, [a, c] = b.files;
  await b.db.tx(['history', 'verifications'], 'readwrite', async t => {
    for (const f of [a, c]) await t.put('history', {accountId: ACCOUNT, fileKey: f.fileKey, purchaseId: f.purchaseId, intendedPath: 'x/' + f.fileName, intendedName: f.fileName, actualName: f.fileName, completedAt: '2026-11-02T00:00:00.000Z', evidence: 'browser-reported-complete'});
    await t.put('verifications', {accountId: ACCOUNT, locationId: loc, fileKey: a.fileKey, state: 'missing', observedAt: '2026-11-03T00:00:00.000Z'});
    await t.put('verifications', {accountId: ACCOUNT, locationId: loc, fileKey: c.fileKey, state: 'missing', coverage: 'confirmed', observedAt: '2026-11-03T00:00:00.000Z'});
  });
  const plan = await b.request('plan', {purchaseIds: IDS, policy: {}, incremental: {locationId: loc, include: ['repair']}, expectedAccount: ACCOUNT});
  const byName = Object.fromEntries(plan.entries.map(e => [e.fileName, [e.status, e.include]]));
  assert.deepEqual(byName[a.fileName], ['needs-verification', false]); assert.deepEqual(byName[c.fileName], ['missing', true]);
});
test('only the latest saved coverage can authorize a repair; older absence remains in history', async () => {
  const b = await background(), loc = (await b.request('backup-location-save', {label: 'Drive', rootName: 'Drive'})).id, [file] = b.files;
  await b.db.tx(['history'], 'readwrite', t => t.put('history', {accountId: ACCOUNT, fileKey: file.fileKey, purchaseId: file.purchaseId,
    intendedPath: 'x/' + file.fileName, intendedName: file.fileName, completedAt: '2026-11-02T00:00:00.000Z', evidence: 'browser-reported-complete'}));
  const apply = (results, options) => b.request('backup-apply', { locationId: loc, expectedAccount: ACCOUNT, results, ...options });
  const planned = async () => {
    const plan = await b.request('plan', {purchaseIds: IDS, incremental: {locationId: loc, include: ['repair']}, expectedAccount: ACCOUNT});
    const row = plan.entries.find(e => e.fileKey === file.fileKey);
    return [row.status, row.include];
  };
  await apply([{fileKey: file.fileKey, state: 'missing', coverage: 'confirmed'}], {checkId: 'first'});
  assert.deepEqual(await planned(), ['needs-verification', false], 'an unfinished save does not authorize repair');
  await apply([], {check: {id: 'first', complete: true, coverage: {mode: 'complete', formats: 'all'}}});
  assert.deepEqual(await planned(), ['missing', true]);
  await b.db.tx(['checks'], 'readwrite', async t => {
    const first = await t.get('checks', 'first');
    await t.put('checks', {...first, finishedAt: '2026-11-03T00:00:00.000Z'});
  });
  await apply([], {check: {id: 'second', complete: true, coverage: {mode: 'partial'}}});
  assert.deepEqual(await planned(), ['needs-verification', false]);
  const old = await b.db.tx(['verifications'], 'readonly', t => t.get('verifications', [ACCOUNT, loc, file.fileKey]));
  assert.equal(old.checkId, 'first');
  assert.equal(old.state, 'missing');
});
test('recognized folder names are kept for future downloads without replacing an existing assignment', async () => {
  const b = await background();
  const policy = await b.request('policy'), P = b.context.LibraryDownloadPaths, ref = P.policyKey(policy.presets['reference-compatible']);
  const r = await b.request('backup-folders', {layout: ref, organize: true, expectedAccount: ACCOUNT, folders: [{purchaseId: 'purchase-1', folder: '261028_Shelf'}, {purchaseId: 'purchase-2', folder: '261028_Shelf'}, {purchaseId: 'unknown', folder: 'X'}, {purchaseId: 'purchase-2', folder: '../up'}]});
  assert.deepEqual(copy(r), {assigned: 1, kept: 0, conflicts: 1, rejected: 2, organized: true});
  const plan = await b.request('plan', {purchaseIds: IDS, policy: {mode: 'all'}, expectedAccount: ACCOUNT});
  assert(plan.entries.filter(e => e.purchaseId === 'purchase-1').every(e => e.target.split('/').includes('261028_Shelf')), 'future downloads use the kept name');
  assert(plan.entries.filter(e => e.purchaseId === 'purchase-2').every(e => !e.target.includes('261028_Shelf')), 'a name in use is not given to another purchase');
  // Again: the existing assignment is kept, never replaced by another name.
  assert.deepEqual(copy(await b.request('backup-folders', {layout: ref, expectedAccount: ACCOUNT, folders: [{purchaseId: 'purchase-1', folder: '261028_Shelf'}, {purchaseId: 'purchase-1', folder: 'Other'}]})), {assigned: 0, kept: 1, conflicts: 1, rejected: 0, organized: false});
  await assert.rejects(b.request('backup-folders', {layout: 'not-a-layout', expectedAccount: ACCOUNT, folders: []}), /cannot keep/u);
  await assert.rejects(b.request('backup-folders', {layout: ref, expectedAccount: 'someone-else', folders: []}), /account changed/u);
});
test('planned folders carry the date of the associated historical order, and none without one', async () => {
  const at = '2024-03-15T10:00:00.000Z', items = ['Prose', 'Comic'].map(title => ({title, kind: 'book', source: 'humble', purchaseKey: 'ORDER-1', sourceBundle: 'Humble Book Bundle: Shelf', purchasedAt: at}));
  const b = await background({state: {libraryItems: items, purchaseSummaries: [{purchaseKey: 'ORDER-1', sourceBundle: 'Humble Book Bundle: Shelf', purchasedAt: at, itemCount: 2}]}});
  const inv = await b.request('inventory'), shelf = inv.purchases.find(p => p.purchaseId === 'purchase-1');
  assert.equal(shelf.purchasedAt, at); assert.equal(shelf.dateSource, 'historical-order');
  const plan = await b.request('plan', {purchaseIds: IDS, policy: {mode: 'all'}, organization: {preset: 'reference-compatible'}, expectedAccount: ACCOUNT});
  const folders = Object.fromEntries(plan.entries.map(e => [e.purchaseId, e.target.split('/').at(-2)]));
  assert.deepEqual(copy(folders), {'purchase-1': '240315_Shelf', 'purchase-2': 'Later'});
});
// ------------------------------------------------------------ campaign dates and stable folders
const row = (name, start) => [name, [], null, start, start, 'books', 'w'];
const YEARS = {layout: 'year-type-bundle', date: 'YYMMDD', undated: 'omit', bundleName: 'compact', stripPrefix: true};
const targetsOf = plan => Object.fromEntries(plan.entries.map(e => [e.purchaseId, e.target.split('/').slice(1, -1).join('/')]));
async function yearSetup(sources) {
  const b = await background({sources, campaigns: [row('Humble Book Bundle: Shelf', '2019-05-01'), row('Humble Book Bundle: Later', '2020-02-03')]});
  const plan = await b.request('plan', {purchaseIds: ['purchase-1', 'purchase-2'], policy: {mode: 'all'}, organization: YEARS, expectedAccount: ACCOUNT});
  const P = b.context.LibraryDownloadPaths, key = P.policyKey(P.normalizeOrganization({root: 'Humble Library', ...YEARS}));
  // purchase-1 was given a folder before campaign dates existed (no recorded year).
  await b.db.tx(['folders'], 'readwrite', t => t.put('folders', {accountId: ACCOUNT, policyKey: key, purchaseId: 'purchase-1', folder: 'Shelf', folderKey: P.pathKey('Shelf'), assignedAt: '2026-11-01T00:00:00.000Z'}));
  return {b, key, first: plan};
}
test('an existing folder assignment keeps its folder and year; a new one takes the campaign date and records its year', async () => {
  const {b, key, first} = await yearSetup();
  assert.deepEqual(copy(targetsOf(first)), {'purchase-1': '2019/Mixed media/190501_Shelf', 'purchase-2': '2020/Books/200203_Later'}, 'new folders use campaign dates');
  const plan = await b.request('plan', {purchaseIds: ['purchase-1', 'purchase-2'], policy: {mode: 'all'}, organization: YEARS, expectedAccount: ACCOUNT});
  assert.deepEqual(copy(targetsOf(plan)), {'purchase-1': 'Undated/Mixed media/Shelf', 'purchase-2': '2020/Books/200203_Later'}, 'the assigned purchase keeps its folder name and year');
  const later = plan.entries.find(e => e.purchaseId === 'purchase-2');
  await b.request('enqueue', {purchaseIds: ['purchase-1', 'purchase-2'], policy: {mode: 'all'}, organization: YEARS, fileKeys: [later.fileKey], stamp: plan.stamp, expectedAccount: ACCOUNT});
  const saved = await b.db.tx(['folders'], 'readonly', t => t.get('folders', [ACCOUNT, key, 'purchase-2']));
  assert.deepEqual([saved.folder, saved.year], ['200203_Later', '2020']);
  // A recorded year is used as recorded.
  await b.db.tx(['folders'], 'readwrite', async t => t.put('folders', {...await t.get('folders', [ACCOUNT, key, 'purchase-2']), year: '2018'}));
  const again = await b.request('plan', {purchaseIds: ['purchase-2'], policy: {mode: 'all'}, organization: YEARS, expectedAccount: ACCOUNT});
  assert.equal(targetsOf(again)['purchase-2'], '2018/Books/200203_Later');
});
test('negative control: deriving the year from the current folder date would move an assigned purchase', async () => {
  const s = fs.readFileSync(new URL('../download-background.js', import.meta.url), 'utf8'), from = 'const year = existing ? existing.year ?? P.yearFolder({ purchasedAt: p.evidenceDate }) : P.yearFolder(p);';
  assert.equal(s.split(from).length, 2);
  const {b} = await yearSetup({'download-background.js': s.replace(from, 'const year = P.yearFolder(p);')});
  const plan = await b.request('plan', {purchaseIds: ['purchase-1'], policy: {mode: 'all'}, organization: YEARS, expectedAccount: ACCOUNT});
  assert.equal(targetsOf(plan)['purchase-1'], '2019/Mixed media/Shelf');
});
test('a legacy purchase folder gains one stable category when the first new file is queued', async () => {
  const {b, key} = await yearSetup();
  const params = {purchaseIds: ['purchase-1'], itemIds: ['item-1'], organization: YEARS, expectedAccount: ACCOUNT};
  const first = await b.request('plan', params);
  await b.request('enqueue', {...params, stamp: first.stamp, fileKeys: [first.entries[0].fileKey]});
  const saved = await b.db.tx(['folders'], 'readonly', t => t.get('folders', [ACCOUNT, key, 'purchase-1']));
  assert.deepEqual(copy([saved.category, saved.folder, saved.year]), [['Mixed media'], 'Shelf', 'Undated']);
  assert.equal(saved.assignedAt, '2026-11-01T00:00:00.000Z');
  // Later evidence can change the title's media type without moving an assigned purchase.
  await b.context.chrome.storage.local.set({mediaTypeOverrides: {'native:download_drm_free:item-2': 'book'}});
  await b.db.tx(['files'], 'readwrite', async t => {
    const file = await t.get('files', [ACCOUNT, b.files[1].fileKey]);
    await t.put('files', {...file, format: 'epub', fileName: 'comic.epub'});
  });
  const next = await b.request('plan', {...params, itemIds: ['item-2'], policy: {mode: 'all'}});
  assert.match(next.entries[0].target, /\/Undated\/Mixed media\/Shelf\//u);
  const newPolicy = await b.request('plan', {...params, organization: {...YEARS, root: 'Other root'}, itemIds: ['item-2']});
  assert.match(newPolicy.entries[0].target, /\/2019\/Books\//u);
});
test('identical content downloaded for a different bundle does not suppress that file', async () => {
  const b = await background(), [a, , c] = b.files, D = b.context.LibraryDownloads;
  // purchase-2's file has the same published content as purchase-1's first file, which was downloaded.
  await b.db.tx(['files', 'history'], 'readwrite', async t => {
    await t.put('files', {...await t.get('files', [ACCOUNT, c.fileKey]), checksums: a.checksums, expectedSize: a.expectedSize});
    await t.put('history', {accountId: ACCOUNT, fileKey: a.fileKey, purchaseId: a.purchaseId, intendedPath: 'x/' + a.fileName, intendedName: a.fileName, actualName: a.fileName, completedAt: '2026-11-02T00:00:00.000Z', evidence: 'browser-reported-complete', signature: D.signature(a)});
  });
  const ask = {purchaseIds: ['purchase-2'], policy: {mode: 'all'}, incremental: {include: ['new']}, expectedAccount: ACCOUNT}, plan = await b.request('plan', ask);
  const entry = plan.entries.find(e => e.fileKey === c.fileKey);
  assert.deepEqual([entry.status, entry.include, entry.selectable], ['not-recorded', true, true]);
  const queued = await b.request('enqueue', {...ask, fileKeys: [c.fileKey], stamp: plan.stamp});
  assert.equal(queued.added, 1, 'the default choice downloads it into the other bundle');
});

async function repeatedBundle() {
  const b = await background(), area = b.context.chrome.storage.local;
  const state = (await area.get('libraryEntitlements')).libraryEntitlements;
  const first = state.scopes[0].observations.filter(o => o.parentId === 'purchase-1');
  state.scopes[0].observations.push(...first.map(o => ({...o, nativeId: o.nativeId + '-copy', parentId: 'purchase-copy'})));
  await area.set({libraryEntitlements: state});
  await b.db.tx(['files', 'purchases'], 'readwrite', async t => {
    const firstRecord = await t.get('purchases', [ACCOUNT, 'purchase-1']);
    await t.put('purchases', {...firstRecord, purchaseId: 'purchase-copy', items: firstRecord.items.map(i => ({...i, itemId: i.itemId + '-copy'}))});
    for (const f of b.files.filter(f => f.purchaseId === 'purchase-1')) await t.put('files', {...f, fileKey: f.fileKey + '-copy',
      purchaseId: 'purchase-copy', itemId: f.itemId + '-copy', providerRef: {...f.providerRef, purchaseId: 'purchase-copy', itemId: f.itemId + '-copy'}});
  });
  return b;
}
const repeatPlan = {purchaseIds: ['purchase-1', 'purchase-copy'], expectedAccount: ACCOUNT};

test('exact complete copies of a named bundle are planned once, with deliberate separate copies available', async () => {
  const b = await repeatedBundle();
  const plan = await b.request('plan', repeatPlan);
  assert.deepEqual(copy(plan.duplicatePurchases), [{purchaseId: 'purchase-copy', representative: 'purchase-1', files: 2, bytes: 300,
    skipped: {title: 'Humble Book Bundle: Shelf', copy: 2, purchasedAt: null, relatedOrderDate: null},
    retained: {title: 'Humble Book Bundle: Shelf', copy: 1, purchasedAt: null, relatedOrderDate: null},
    matchedFiles: 2, matchedNonDownloads: 0, checksums: {md5: 2, sha1: 0}, coverage: 'plan'}]);
  assert(plan.entries.filter(row => row.purchaseId === 'purchase-copy').every(row => !row.selectable && !row.include));
  assert.equal((await b.request('plan', {...repeatPlan, policy: {duplicatePurchases: 'separate'}})).entries.filter(row => row.include).length, 4);
  assert.equal((await b.request('plan', {...repeatPlan, keepPurchaseIds: ['purchase-copy']})).entries.filter(row => row.include).length, 4);
  assert.equal((await b.request('plan', {...repeatPlan, itemIds: ['item-1', 'item-1-copy']})).entries.filter(row => row.include).length, 2, 'partial selections stay independent');
});

test('matching resolved entries with no direct download do not block checksum-backed bundle equivalence', async () => {
  const b = await repeatedBundle(), area = b.context.chrome.storage.local;
  const state = (await area.get('libraryEntitlements')).libraryEntitlements;
  const ids = repeatPlan.purchaseIds;
  for (const id of ids) state.scopes[0].observations.push(obs(id + '-placeholder', 'Sample bundle link', id, 'Humble Book Bundle: Shelf', []));
  await area.set({libraryEntitlements: state});
  const set = async (id, resolution, problems = []) => b.db.tx(['purchases'], 'readwrite', async t => {
    const row = await t.get('purchases', [ACCOUNT, id]);
    const entry = {itemId: id + '-placeholder', resolution, files: 0, problems};
    await t.put('purchases', {...row, items: [...row.items.filter(item => item.itemId !== entry.itemId), entry]});
  });
  for (const id of ids) await set(id, 'no-direct-download');
  const plan = await b.request('plan', repeatPlan);
  assert.equal(plan.duplicatePurchases[0].matchedNonDownloads, 1);
  assert.equal(plan.duplicatePurchases[0].matchedFiles, 2);
  assert.equal(plan.duplicatePurchases[0].bytes, 300);

  await set(ids[1], 'not-accessible');
  assert.equal((await b.request('plan', repeatPlan)).duplicatePurchases.length, 0);
  await set(ids[1], 'no-direct-download', ['malformed-download']);
  assert.equal((await b.request('plan', repeatPlan)).duplicatePurchases.length, 0);
  await set(ids[1], 'no-direct-download');
  state.scopes[0].observations.at(-1).title = 'Different bundle link';
  await area.set({libraryEntitlements: state});
  assert.equal((await b.request('plan', repeatPlan)).duplicatePurchases.length, 0);

  state.scopes[0].observations.at(-1).title = 'Sample bundle link';
  await area.set({libraryEntitlements: state});
  await b.db.tx(['files'], 'readwrite', async t => {
    const f = await t.get('files', [ACCOUNT, b.files[0].fileKey + '-copy']);
    await t.put('files', {...f, checksums: {}});
  });
  assert.equal((await b.request('plan', repeatPlan)).duplicatePurchases.length, 0, 'downloadable files still require checksums');
});

test('partial data, different tiers and revised checksums keep bundle copies independent', async () => {
  const b = await repeatedBundle();
  const original = await b.db.tx(['purchases'], 'readonly', t => t.get('purchases', [ACCOUNT, 'purchase-copy']));
  const put = value => b.db.tx(['purchases'], 'readwrite', t => t.put('purchases', value));
  await put({...original, status: 'partial'});
  assert.equal((await b.request('plan', repeatPlan)).duplicatePurchases.length, 0);
  await put({...original, redeemElsewhere: 1});
  assert.equal((await b.request('plan', repeatPlan)).duplicatePurchases.length, 0);
  await put(original);
  await b.db.tx(['files'], 'readwrite', async t => {
    const f = await t.get('files', [ACCOUNT, b.files[0].fileKey + '-copy']);
    await t.put('files', {...f, checksums: {md5: 'c'.repeat(32)}});
  });
  assert.equal((await b.request('plan', repeatPlan)).duplicatePurchases.length, 0);
});

test('later plans can use a complete equivalent purchase without writing fictitious completion', async () => {
  const b = await repeatedBundle();
  const files = b.files.filter(f => f.purchaseId === 'purchase-1');
  await b.db.tx(['history'], 'readwrite', async t => {
    for (const f of files) await t.put('history', {accountId: ACCOUNT, fileKey: f.fileKey, purchaseId: f.purchaseId,
      completedAt: '2026-11-03T00:00:00.000Z', signature: b.D.signature(f)});
  });
  const ask = {...repeatPlan, purchaseIds: ['purchase-copy']};
  assert.equal((await b.request('plan', ask)).duplicatePurchases[0].representative, 'purchase-1');
  assert.equal((await b.request('plan', {...ask, incremental: {include: ['new']}})).duplicatePurchases[0].representative, 'purchase-1');
  assert.equal((await b.request('plan', {...ask, incremental: {locationId: 'browser-downloads', include: ['new']}})).duplicatePurchases.length, 0, 'any recorded completion elsewhere is not a verified backup');
  await b.db.tx(['checks', 'verifications'], 'readwrite', async t => {
    await t.put('checks', {id: 'latest', accountId: ACCOUNT, locationId: 'browser-downloads', startedAt: '2026-11-04T00:00:00.000Z'});
    for (const f of files) await t.put('verifications', {accountId: ACCOUNT, locationId: 'browser-downloads', fileKey: f.fileKey,
      state: 'located', checksum: {algorithm: 'md5', expected: f.checksums.md5, result: 'match'}, checkId: 'latest'});
  });
  const update = await b.request('plan', {...ask, incremental: {locationId: 'browser-downloads', include: ['new', 'repair']}});
  assert.equal(update.duplicatePurchases[0].representative, 'purchase-1', 'the checked folder supplies its own evidence');
  assert.equal((await b.db.tx(['verifications'], 'readonly', t => t.query('verifications'))).length, 2);
  assert.equal((await b.db.tx(['history'], 'readonly', t => t.query('history'))).length, 2);
});

// The downloaded purchase deliberately sorts after the never-downloaded repeat purchase, so a choice
// by identifier alone would pick the wrong one.
const copyFiles = b => b.files.filter(f => f.purchaseId === 'purchase-1').map(f => ({...f, fileKey: f.fileKey + '-copy', purchaseId: 'purchase-copy', itemId: f.itemId + '-copy'}));
async function downloadedCopy(b) {
  await b.db.tx(['history'], 'readwrite', async t => {
    for (const f of copyFiles(b)) t.put('history', {accountId: ACCOUNT, fileKey: f.fileKey, purchaseId: f.purchaseId, completedAt: '2026-11-03T00:00:00.000Z', signature: b.D.signature(f), intendedName: f.fileName, expectedSize: f.expectedSize});
  });
}
// The provider replaced one title's file in the bundle: both purchases list the new version.
async function reupload(b, item = 'item-1') {
  await b.db.tx(['files'], 'readwrite', async t => {
    for (const key of [b.files.find(f => f.itemId === item).fileKey, b.files.find(f => f.itemId === item).fileKey + '-copy']) {
      const f = await t.get('files', [ACCOUNT, key]); await t.put('files', {...f, expectedSize: f.expectedSize + 7, checksums: {md5: 'c'.repeat(32)}});
    }
  });
}
async function checked(b, results) {
  await b.db.tx(['checks', 'verifications'], 'readwrite', async t => {
    await t.put('checks', {id: 'latest', accountId: ACCOUNT, locationId: 'browser-downloads', startedAt: '2026-11-04T00:00:00.000Z', finishedAt: '2026-11-04T00:01:00.000Z', complete: true, coverage: {mode: 'complete'}});
    for (const [fileKey, v] of results) await t.put('verifications', {accountId: ACCOUNT, locationId: 'browser-downloads', fileKey, checkId: 'latest', ...v});
  });
}
const included = plan => plan.entries.filter(e => e.include).map(e => [e.purchaseId, e.fileName, e.status]).sort();

test('repeat purchases: a provider update of the downloaded purchase is planned there, and the repeat copy is skipped', async () => {
  const b = await repeatedBundle();
  await downloadedCopy(b); await reupload(b);
  const plan = await b.request('plan', repeatPlan);
  assert.equal(plan.duplicatePurchases.length, 1);
  assert.equal(plan.duplicatePurchases[0].representative, 'purchase-copy', 'the purchase with recorded downloads is kept');
  assert.deepEqual(copy(included(plan)), [['purchase-copy', 'prose.epub', plan.entries.find(e => e.purchaseId === 'purchase-copy' && e.fileName === 'prose.epub').status]]);
  assert.ok(plan.entries.filter(e => e.purchaseId === 'purchase-1').every(e => e.status === 'identical-bundle-copy' && !e.include));
  const update = await b.request('plan', {...repeatPlan, incremental: {include: ['new', 'updates']}});
  assert.equal(update.duplicatePurchases[0]?.representative, 'purchase-copy');
  assert.deepEqual(copy(included(update)), [['purchase-copy', 'prose.epub', 'changed']], 'the update is never hidden behind the repeat purchase');
});

test('repeat purchases in one undated shared folder: confirmed shared copies keep the repeat purchase out of an Update', async () => {
  const b = await repeatedBundle();
  await downloadedCopy(b);
  const shared = f => ({state: 'ambiguous', reason: 'content-confirmed-shared', relativePath: 'Shelf/' + f.fileName, checksum: {algorithm: 'md5', result: 'match', expected: f.checksums.md5}});
  await checked(b, [...b.files.filter(f => f.purchaseId === 'purchase-1'), ...copyFiles(b)].map(f => [f.fileKey, shared(f)]));
  const update = await b.request('plan', {...repeatPlan, incremental: {locationId: 'browser-downloads', include: ['new', 'repair', 'replace', 'updates']}});
  assert.deepEqual(copy(included(update)), [], 'nothing is downloaded again: ' + JSON.stringify(update.entries.map(e => [e.purchaseId, e.status])));
  assert.equal(update.duplicatePurchases[0]?.representative, 'purchase-copy');
  // A provider update since: the downloaded purchase gets it, the repeat purchase is still skipped.
  await reupload(b);
  const changed = await b.request('plan', {...repeatPlan, incremental: {locationId: 'browser-downloads', include: ['new', 'repair', 'replace', 'updates']}});
  assert.deepEqual(copy(included(changed)), [['purchase-copy', 'prose.epub', 'changed']]);
  assert.equal(changed.duplicatePurchases[0]?.representative, 'purchase-copy');
});

test('repeat purchases: a damaged copy of the downloaded purchase is repaired there, never suppressed', async () => {
  const b = await repeatedBundle();
  await downloadedCopy(b);
  const [prose, comic] = copyFiles(b);
  await checked(b, [[prose.fileKey, {state: 'mismatch', reason: 'checksum-differs', relativePath: 'Shelf/' + prose.fileName, checksum: {algorithm: 'md5', result: 'mismatch', expected: prose.checksums.md5}}],
    [comic.fileKey, {state: 'located', reason: 'expected-path', relativePath: 'Shelf/' + comic.fileName, checksum: {algorithm: 'md5', result: 'match', expected: comic.checksums.md5}}]]);
  const update = await b.request('plan', {...repeatPlan, incremental: {locationId: 'browser-downloads', include: ['new', 'replace']}});
  assert.equal(update.duplicatePurchases[0]?.representative, 'purchase-copy');
  assert.deepEqual(copy(included(update)), [['purchase-copy', 'prose.epub', 'differs']]);
});

test('flat paths survive separately planned purchases and backup lookup', async () => {
  const b = await repeatedBundle(), organization = {layout: 'type'};
  await b.request('policy-set', {organization, expectedAccount: ACCOUNT});
  const ask = {...repeatPlan, policy: {duplicatePurchases: 'separate'}};
  const together = await b.request('plan', ask);
  const apart = await Promise.all(ask.purchaseIds.map(purchaseId => b.request('plan', {...ask, purchaseIds: [purchaseId]})));
  const targets = plan => plan.entries.map(e => e.target).sort();
  assert.deepEqual(copy(targets(together)), copy(apart.flatMap(targets).sort()));
  assert.equal(new Set(targets(together)).size, 4);
  const expected = await b.request('backup-expected', {locationId: 'browser-downloads', expectedAccount: ACCOUNT});
  const file = together.entries.find(e => e.fileName === 'prose.epub');
  const B = b.context.LibraryDownloadBackup;
  const found = B.match(B.buildIndex([{path: file.target, size: file.expectedSize}]), expected.files);
  assert.equal(found.results.get(file.fileKey).state, 'located');
  assert.notEqual(found.results.get(file.fileKey + '-copy').state, 'located');
});

test('an idle or disabled worker cancels the old repeating alarm without writing queue state', async () => {
  const b = await background();
  await settle();
  assert.equal(b.alarm, null);
  const puts = b.db.stats.puts;
  b.context.chrome.alarms.create('hcl-downloads', {periodInMinutes: 1});
  b.fireAlarm();
  await settle();
  assert.equal(b.alarm, null);
  assert.equal(b.db.stats.puts, puts);
  await b.context.chrome.storage.local.set({hclDownloadsExperimental: false});
  b.fireAlarm();
  await settle();
  assert.equal(b.alarm, null);
  assert.equal(b.db.stats.puts, puts);
});

test('a one-shot alarm covers pending discovery and clears when it becomes blocked', async () => {
  const b = await background();
  await b.discovery.start(ACCOUNT, [{purchaseId: 'purchase-1'}], {mode: 'all'});
  const later = Date.now() + 300_000;
  await b.db.tx(['purchases'], 'readwrite', async t => {
    const row = await t.get('purchases', [ACCOUNT, 'purchase-1']);
    await t.put('purchases', {...row, nextAttemptAt: later});
  });
  b.fireAlarm();
  await settle();
  assert.equal(b.alarm?.when, later, 'the next wake uses the persisted retry deadline');
  assert.equal(b.alarm.periodInMinutes, undefined);
  await b.db.tx(['purchases'], 'readwrite', async t => {
    const row = await t.get('purchases', [ACCOUNT, 'purchase-1']);
    await t.put('purchases', {...row, nextAttemptAt: null});
  });
  b.fireAlarm();
  await settle();
  assert.equal((await b.discovery.status(ACCOUNT)).paused.reason, 'provider-unavailable');
  assert.equal(b.alarm, null, 'the registered provider tab can wake work after it becomes available');
});

test('confirmed deletion clears only manager data and refuses active transfers or stale folder results', async () => {
  const b = await background(), area = b.context.chrome.storage.local;
  await settle();
  const before = await area.get(['libraryEntitlements', 'humbleAccountId']);
  await b.request('confirm-provider-account', {expectedAccount: ACCOUNT, confirmed: true});
  await assert.rejects(b.request('delete-data', {}), /Confirm/u);
  const active = {id: 'synthetic-active', state: 'downloading', accountId: ACCOUNT, seq: 1};
  await b.db.tx(['queue'], 'readwrite', t => t.put('queue', active));
  await assert.rejects(b.request('delete-data', {confirmed: true}), /Finish or cancel/u);
  assert.equal(b.handlesCleared, 0);
  await b.db.tx(['queue'], 'readwrite', t => t.delete('queue', active.id));
  await area.set({'dlm:humble:0': {historical: true}, 'unrelated': 'retained'});
  assert.equal((await b.request('delete-data', {confirmed: true})).cleared, true);
  assert.equal(b.handlesCleared, 1);
  assert.deepEqual(await area.get(['libraryEntitlements', 'humbleAccountId']), before);
  assert.equal((await area.get('unrelated')).unrelated, 'retained');
  assert.equal((await area.get({'dlm:humble:0': null}))['dlm:humble:0'], null);
  assert.equal((await area.get('hclDownloadsExperimental')).hclDownloadsExperimental, false);
  assert(Object.entries(b.db.snapshot()).every(([key, records]) => key === 'control' || !records.length));
  await assert.rejects(b.request('backup-apply', {locationId: 'browser-downloads'}), /Check the folder again/u);
});

test('startup progress: only the Humble tab can report a stage, and the manager sees it with the engine state', async () => {
  const b = await background();
  const send = (message, sender) => { for (const l of b.listeners) if (l(message, sender, () => {}) === true) break; };
  const tab = {id: 'ext', url: 'https://www.humblebundle.com/home/library', tab: {id: 7}, frameId: 0};
  assert.equal((await b.request('state')).providerProgress, null, 'nothing reported yet');
  send({type: 'HCL_DL_PROVIDER_PROGRESS', stage: 'finding', done: 3, total: 6}, {...tab, id: 'other-extension'});
  send({type: 'HCL_DL_PROVIDER_PROGRESS', stage: 'finding', done: 3, total: 6}, {...tab, frameId: 2});
  send({type: 'HCL_DL_PROVIDER_PROGRESS', stage: 'finding', done: 3, total: 6}, {id: 'ext', url: 'https://evil.example/', tab: {id: 7}, frameId: 0});
  send({type: 'HCL_DL_PROVIDER_PROGRESS', stage: 'secret-link', done: 3, total: 6}, tab);
  assert.equal((await b.request('state')).providerProgress, null, 'other senders and unknown stages are ignored');
  send({type: 'HCL_DL_PROVIDER_PROGRESS', stage: 'finding', done: 3, total: 6, link: 'https://dl.humble.com/x?token=SECRET'}, tab);
  const p = (await b.request('state')).providerProgress;
  assert.deepEqual({stage: p.stage, done: p.done, total: p.total}, {stage: 'finding', done: 3, total: 6});
  assert(!JSON.stringify(p).includes('SECRET'), 'only the stage and counts are kept');
});

test('permission missing when the background starts: unfinished work is held, finished groups are not', async () => {
  const b = await background();
  const plan = await b.request('plan', {purchaseIds: IDS, policy: {}, expectedAccount: ACCOUNT});
  const [a, c] = plan.entries.filter(e => e.include);
  const done = await b.request('enqueue', {purchaseIds: IDS, policy: {}, fileKeys: [a.fileKey], stamp: plan.stamp, expectedAccount: ACCOUNT});
  const plan2 = await b.request('plan', {purchaseIds: IDS, policy: {}, expectedAccount: ACCOUNT});
  const open = await b.request('enqueue', {purchaseIds: IDS, policy: {}, fileKeys: [c.fileKey], stamp: plan2.stamp, expectedAccount: ACCOUNT}); await settle();
  // The first group finished before the browser closed.
  await b.db.tx(['queue'], 'readwrite', async t => { for (const it of await t.query('queue', {index: 'session', prefix: [done.sessionId]})) await t.put('queue', {...it, state: 'completed', completedAt: '2026-11-05T00:00:00.000Z'}); });
  const restarted = await background({db: b.db, downloadPermission: false}); await settle();
  const s = await restarted.request('state');
  assert.equal(s.permission, false); assert.equal(s.paused, true);
  const sessions = copy(await restarted.request('sessions'));
  assert.equal(sessions.find(x => x.id === open.sessionId)?.held?.reason, 'permission-revoked', JSON.stringify(sessions));
  assert.equal(sessions.find(x => x.id === done.sessionId)?.held ?? null, null, 'a finished group is not counted as held');
  assert.equal(s.heldSessions, 1);
});

test('a cached downloads namespace does not grant or restore permission after revocation', async () => {
  const b = await background({downloadPermission: false});
  assert.ok(b.context.chrome.downloads);
  assert.equal((await b.request('state')).permission, false);
  await assert.rejects(b.request('enqueue', {fileKeys: [b.files[0].fileKey]}), /Enable downloads/);
  assert.equal((await b.request('state')).counts.queued, 0);
});
