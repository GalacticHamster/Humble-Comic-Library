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
const FILES = ['library-entitlements.js', 'download-store.js', 'download-paths.js', 'download-core.js', 'download-migrate.js', 'download-discovery.js', 'download-history.js', 'download-humble.js', 'download-background.js'];
const obs = (nativeId, title, parentId, parentTitle, formats) => ({scope: SCOPE, namespace: 'download_drm_free', nativeId, title, parentId, parentTitle, source: 'authenticated-humble-library',
  observedAt: '2026-11-01T00:00:00.000Z', firstObservedAt: '2026-11-01T00:00:00.000Z', delivery: {platforms: ['ebook'], formats},
  eligibility: {expired: false, preOrdered: false, outOfStock: false, redeemable: true, directRedeem: false, parentPreOrder: false, revoked: null, temporaryAccess: null, giftStatus: 'unassigned', parentType: 'bundle', integration: 'none', redemptionGroups: 'none',
    unavailableBefore: {state: 'none', value: null}, unavailableAfter: {state: 'none', value: null}, redeemedAt: {state: 'none', value: null}}});

// sources: file -> replacement text (negative controls run an altered copy of one module).
export async function background({sources = {}} = {}) {
  let stored = {humbleAccountId: ACCOUNT, humbleProfileLabel: '', hclDownloadsExperimental: true,
    libraryEntitlements: {version: 1, scopes: [{...SCOPE, localAccountId: ACCOUNT, profileLabel: '', lastScan: null, sync: null,
      observations: [obs('item-1', 'Prose', 'purchase-1', 'Humble Book Bundle: Shelf', ['epub']), obs('item-2', 'Comic', 'purchase-1', 'Humble Book Bundle: Shelf', ['cbz']), obs('item-3', 'Later', 'purchase-2', 'Humble Book Bundle: Later', ['epub'])]}]}};
  const listeners = [], downloads = fakeDownloads({extensionId: 'ext'});
  const area = {get: async d => d === null ? copy(stored) : typeof d === 'string' ? {[d]: copy(stored[d])} : Array.isArray(d) ? Object.fromEntries(d.map(k => [k, copy(stored[k])])) : {...copy(d), ...Object.fromEntries(Object.keys(d).filter(k => k in stored).map(k => [k, copy(stored[k])]))},
    set: async patch => { stored = {...stored, ...copy(patch)}; }, remove: async keys => { for (const k of [].concat(keys)) delete stored[k]; }};
  const event = () => ({addListener: f => listeners.push(f)});
  const chrome = {runtime: {id: 'ext', getURL: p => 'chrome-extension://ext/' + p, getManifest: () => ({version: 'test'}), onMessage: {addListener: f => listeners.push(f)}, sendMessage: async () => null},
    storage: {local: area, session: {get: async d => ({...d}), set: async () => {}}, onChanged: event()}, alarms: {get: async () => null, create: () => {}, clear: async () => {}, onAlarm: event()},
    permissions: {onAdded: event(), onRemoved: event()}, tabs: {sendMessage: async () => { throw Error('no tab'); }}, downloads: {...downloads, onChanged: event(), show: () => {}}};
  const context = vm.createContext({console, URL, TextEncoder, TextDecoder, FormData, AbortSignal, Date, crypto: webcrypto, setTimeout, clearTimeout, structuredClone, chrome, navigator: {userAgent: 'Node'}});
  context.globalThis = context;
  for (const f of FILES) {
    vm.runInContext(sources[f] ?? fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8'), context, {filename: f});
    // The background opens the memory store in place of IndexedDB.
    if (f === 'download-store.js') { const S = context.LibraryDownloadStore, db = S.memory(); context.LibraryDownloadStore = {...S, indexedDB: async () => db}; context.testDb = db; }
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
  return {request, db, files, engine: service.engine, downloads, D, context, setAccount: id => { stored.humbleAccountId = id; }};
}

const IDS = ['purchase-1', 'purchase-2'];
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
  await b.request('backup-apply', {locationId: c.id, expectedAccount: ACCOUNT, results: [{fileKey: prose.fileKey, state: 'missing'}], check: {id: 'check-b', complete: true}});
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
