import test from 'node:test';
import assert from 'node:assert/strict';
import {load, fakeDownloads, file, copy, settle, ACCOUNT} from './download-fixture.mjs';

const ctx = load(['download-store.js', 'download-paths.js', 'download-core.js']), L = ctx.LibraryDownloads, S = ctx.LibraryDownloadStore;
const f = (n, o = {}) => L.normalizeFile(file(n, o));
const sig = x => L.signature(x);

test('provider changes: contents, an added checksum, a rename and unchanged files are told apart', () => {
  const before = f(1), history = {signature: sig(before), intendedName: before.fileName, expectedSize: before.expectedSize};
  assert.equal(L.providerChange(history, before), 'unchanged');
  assert.equal(L.providerChange(history, f(1, {checksums: {md5: 'e'.repeat(32)}})), 'content-changed', 'a different checksum');
  assert.equal(L.providerChange(history, f(1, {fileName: 'renamed.epub'})), 'renamed', 'same contents, new name');
  const sizeOnly = {signature: 'size:100', intendedName: before.fileName, expectedSize: 100};
  assert.equal(L.providerChange(sizeOnly, f(1, {expectedSize: 100})), 'checksum-added', 'a checksum newly published for the same size');
  assert.equal(L.providerChange(sizeOnly, f(1, {expectedSize: 101})), 'content-changed', 'and a different size is a change');
  assert.equal(L.providerChange(null, before), null);
  // The same filename and size with a different checksum is a change, not the same file.
  assert.equal(L.providerChange(history, f(1, {checksums: {md5: 'a'.repeat(32)}, expectedSize: before.expectedSize})), 'content-changed');
});
test('incremental categories come from evidence; imported history never establishes presence', () => {
  const x = f(1), done = {signature: sig(x), intendedName: x.fileName}, cat = o => L.incrementalCategory({file: x, ...o});
  assert.equal(cat({open: true}), 'queued');
  assert.equal(cat({history: done}), 'satisfied');
  assert.equal(cat({imported: {completion: {signature: sig(x)}, fileName: x.fileName}}), 'needs-verification', 'untrusted by default');
  assert.equal(cat({imported: {completion: {signature: sig(x)}, fileName: x.fileName}, trustImported: true}), 'satisfied-imported');
  assert.equal(cat({imported: {completion: {signature: sig(x)}, conflict: 'different-file-version'}, trustImported: true}), 'needs-verification', 'a conflicting import is never trusted');
  // Location workflow: only location evidence satisfies.
  assert.equal(cat({mode: 'location', history: done}), 'needs-verification', 'a recorded download is not proof the file is in this backup');
  assert.equal(cat({mode: 'location', verification: {state: 'located', providerSignature: sig(x)}}), 'satisfied');
  assert.equal(cat({mode: 'location', verification: {state: 'missing', coverage: 'confirmed'}, history: done}), 'missing');
  // A missing result without confirmed coverage (an older check, or a place only inferred) is no
  // evidence of absence: the file is only recorded as downloaded, never a repair.
  assert.equal(cat({mode: 'location', verification: {state: 'missing'}, history: done}), 'needs-verification');
  assert.equal(cat({mode: 'location', verification: {state: 'missing'}}), 'not-recorded', 'never downloaded: not in the backup yet, not a repair');
  assert.equal(cat({mode: 'location', verification: {state: 'mismatch', localSize: 90}}), 'differs', 'present but different: not missing');
  // The size Humble actually served when this browser downloaded it: the served version is present.
  const served = {...done, sizeCheck: 'differs-from-expected', bytes: 90};
  assert.equal(cat({mode: 'location', verification: {state: 'mismatch', localSize: 90}, history: served}), 'satisfied');
  assert.equal(cat({mode: 'location', verification: {state: 'mismatch', localSize: 91}, history: served}), 'differs');
  assert(L.INCLUDE.replace.includes('differs') && !L.INCLUDE.repair.includes('differs'));
  assert.equal(cat({mode: 'location', verification: {state: 'ambiguous'}}), 'uncertain');
  assert.equal(cat({mode: 'location', verification: {state: 'located', providerSignature: 'md5:' + 'f'.repeat(32), expectedSize: x.expectedSize}}), 'changed');
  assert.equal(cat({history: {...done, signature: 'md5:' + 'f'.repeat(32)}}), 'changed');
  assert.equal(cat({failed: true}), 'failed-before');
  // New: by the verified purchase date, else by when the file was first listed; never invented.
  assert.equal(cat({purchasedAt: '2026-12-01T00:00:00Z', lastBackupAt: '2026-11-01T00:00:00Z'}), 'new-purchase');
  assert.equal(L.incrementalCategory({file: {...x, firstListedAt: '2026-12-01T00:00:00Z'}, lastBackupAt: '2026-11-01T00:00:00Z'}), 'newly-listed');
  assert.equal(cat({purchasedAt: null, lastBackupAt: '2026-11-01T00:00:00Z'}), 'not-recorded', 'no date: not called new');
  assert.equal(cat({purchasedAt: '2026-12-01T00:00:00Z', lastBackupAt: null}), 'not-recorded', 'no earlier backup: not called new');
});
test('a categorized plan selects by category, and a repair re-downloads only the missing file', async () => {
  const files = [f(1), f(2), f(3)], paths = new Map(files.map(x => [x.fileKey, 'Humble Library/Books/B/' + x.fileName]));
  const categories = new Map([[files[0].fileKey, {category: 'satisfied', include: false}], [files[1].fileKey, {category: 'missing', include: true, newCopy: true}], [files[2].fileKey, {category: 'not-recorded', include: true}]]);
  const p = L.plan({files, paths, categories});
  assert.deepEqual(copy(p.entries.map(e => [e.status, e.include])), [['satisfied', false], ['missing', true], ['not-recorded', true]]);
  // The engine re-downloads the missing file (completed before) as a new copy; the other is initial.
  const db = S.memory(), api = fakeDownloads({extensionId: 'x'});
  const engine = L.createEngine({db, downloads: api, extensionId: 'x', provider: {id: 'humble', allowUrl: () => true, acquire: async i => ({ok: true, url: 'https://dl.example/' + i.file.itemId})}, account: async () => ACCOUNT});
  await engine.enqueue([{file: files[1], target: paths.get(files[1].fileKey)}]); await settle(); await engine.changed(api.finish(1)); await settle();
  const r = await engine.enqueue(p.entries.filter(e => e.include).map(e => ({file: e.file, target: e.target, newCopy: e.newCopy})));
  assert.equal(r.added, 2);
  const kinds = (await engine.status({states: L.STATES})).items.filter(i => i.state !== 'completed').map(i => [i.fileKey.split(':')[1], i.state]);
  assert.equal(kinds.length, 2);
  // Without the per-entry decision the completed file would be skipped.
  const again = await engine.enqueue([{file: files[1], target: paths.get(files[1].fileKey)}]);
  assert.equal(again.skipped[0].reason, 'already-queued');
});
test('identical content belonging to another purchase is its own category, never selected by default and never the purchase\'s copy', () => {
  const x = f(1), cat = o => L.incrementalCategory({file: x, ...o});
  const shared = {state: 'ambiguous', reason: 'content-confirmed-shared', checksum: {result: 'match'}};
  assert.equal(cat({mode: 'location', verification: shared}), 'equivalent-present');
  assert.equal(cat({mode: 'location', verification: {...shared, checksum: null}}), 'uncertain', 'not read: still uncertain');
  assert.equal(cat({mode: 'location', verification: {state: 'ambiguous', reason: 'several-candidates'}}), 'uncertain');
  assert.equal(cat({equivalent: true}), 'equivalent-downloaded');
  assert.equal(cat({equivalent: true, history: {signature: sig(x), intendedName: x.fileName}}), 'satisfied', 'its own completion comes first');
  for (const group of Object.values(L.INCLUDE)) assert(!group.includes('equivalent-present') && !group.includes('equivalent-downloaded'));
});
