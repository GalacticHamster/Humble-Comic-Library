// Negative controls for the backup safeguards: each safeguard is removed from a copy of its module,
// and the scenario it protects must then go wrong. Every removed snippet must exist exactly once,
// so a refactoring cannot silently empty a control.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {load, fakeDownloads, file, settle, ACCOUNT} from './download-fixture.mjs';

function altered(module, pairs, deps = []) {
  let source = fs.readFileSync(new URL('../' + module, import.meta.url), 'utf8');
  for (const [from, to] of pairs) { assert.equal(source.split(from).length, 2, module + ': ' + from.slice(0, 60)); source = source.replace(from, () => to); }
  return load(deps, {}, {[module]: source});
}
const pf = (key, name, size, bundle) => ({fileKey: key, fileName: name, expectedSize: size, checksums: {}, paths: [{layout: 'r', path: `Humble Library/Books/${bundle}/${name}`}], names: []});
const local = (path, size) => ({path, size, lastModified: 1});
const backupOf = ctx => ctx.LibraryDownloadBackup;

test('negative control: matching a shared name and size elsewhere would pick a file', () => {
  const files = [pf('a', 'book.pdf', 500, 'One'), pf('b', 'book.pdf', 500, 'Two')], entries = [local('Loose/book.pdf', 500)];
  const B = backupOf(load(['download-backup.js']));
  assert.equal(B.match(B.buildIndex(entries), [files[0]]).results.get('a').state, 'probable', 'unique: probable');
  assert.equal(B.match(B.buildIndex(entries), files).results.get('a').state, 'ambiguous', 'shared: ambiguous');
  const broken = backupOf(altered('download-backup.js', [["      else if (names.length === 1 && !shared && (claims.get(names[0].entry.id) ?? []).length === 1 && f.expectedSize != null)", "      else if (names.length >= 1 || list.some(c => c.rank === 'name-size'))"]]));
  assert.notEqual(broken.match(broken.buildIndex(entries), files).results.get('a').state, 'ambiguous', 'the shared-name rule is what keeps it ambiguous');
});
test('negative control: identifying files by size alone would claim an unrelated file', () => {
  const files = [pf('a', 'Volume 1.pdf', 777, 'One')], entries = [local('Elsewhere/unrelated.bin', 777)];
  const B = backupOf(load(['download-backup.js']));
  assert.equal(B.match(B.buildIndex(entries), files).results.get('a').state, 'unknown');
  const broken = backupOf(altered('download-backup.js', [["      for (const n of f.names) for (const entry of index.byName.get(n) ?? []) consider(entry, f.plannedNames.has(n) ? 'planned' : f.recordedNames.has(n) ? 'recorded' : 'provider');", "      for (const entry of index.files) if (entry.size === f.expectedSize) consider(entry, 'provider');"]]));
  assert.notEqual(broken.match(broken.buildIndex(entries), files).results.get('a').state, 'unknown', 'name lookups are what prevent it');
});
test('negative control: an incomplete listing would mark files missing', () => {
  const files = [pf('a', 'v1.pdf', 1, 'One'), pf('b', 'v2.pdf', 2, 'One')], entries = [local('One/v1.pdf', 1)];
  const B = backupOf(load(['download-backup.js']));
  assert.equal(B.match(B.buildIndex(entries), files, {complete: false}).results.get('b').state, 'unknown');
  const broken = backupOf(altered('download-backup.js', [["      else if (complete && inScope(f)) { state = 'missing';", "      else if (inScope(f)) { state = 'missing';"]]));
  assert.equal(broken.match(broken.buildIndex(entries), files, {complete: false}).results.get('b').state, 'missing', 'the completeness rule is what prevents it');
});
test('negative control: imported history would count as present in a checked folder', () => {
  const core = ['download-paths.js', 'download-core.js'], L = load(core).LibraryDownloads, x = L.normalizeFile(file(1));
  const imported = {completion: {signature: L.signature(x)}, fileName: x.fileName};
  assert.equal(L.incrementalCategory({file: x, imported, mode: 'location'}), 'needs-verification');
  const broken = altered('download-core.js', [["      if (history || imported) return 'needs-verification';\n    } else {", "      if (history || imported) return 'satisfied';\n    } else {"]], ['download-paths.js']).LibraryDownloads;
  assert.equal(broken.incrementalCategory({file: x, imported, mode: 'location'}), 'satisfied', 'the location rule is what prevents it');
});
test('negative control: a browser download ID in an imported history would survive validation', () => {
  const Hy = load(['download-history.js']).LibraryDownloadHistory;
  const manifest = {format: Hy.FORMAT, version: 1, provider: 'humble', exportedAt: '2026-12-01T00:00:00.000Z', source: {id: '11111111-2222-4333-8444-555555555555'}, account: {digest: 'a'.repeat(64)},
    records: [{fileKey: 'humble:i1:f', downloadId: 42, attemptId: 'x', completion: null, verifications: []}]};
  assert.equal(Hy.validate(manifest, {provider: 'humble'}).manifest.records[0].downloadId, undefined);
  const broken = altered('download-history.js', [["fileKey: r.fileKey, purchaseId: r.purchaseId ?? null,", "...r, fileKey: r.fileKey, purchaseId: r.purchaseId ?? null,"]]).LibraryDownloadHistory;
  assert.equal(broken.validate(manifest, {provider: 'humble'}).manifest.records[0].downloadId, 42, 'rebuilding records field by field is what drops it');
});
test('negative control: a held session would be released by unrelated work', async () => {
  const run = async L => {
    const S = load(['download-store.js']).LibraryDownloadStore, db = S.memory(), api = fakeDownloads({extensionId: 'x'});
    const engine = L.createEngine({db, downloads: api, extensionId: 'x', provider: {id: 'humble', allowUrl: () => true, acquire: async i => ({ok: true, url: 'https://dl.example/' + i.file.itemId})}, account: async () => ACCOUNT, settings: {concurrency: 1}});
    const f = n => ({file: L.normalizeFile(file(n)), target: 'Humble Library/Books/B/t' + n + '.epub'});
    const held = await engine.enqueue([f(1), f(2)]); await settle();
    await engine.sessionCommand('hold', held.sessionId); await engine.changed(api.finish(1)); await settle();
    await engine.command('resume-all'); await engine.enqueue([f(3)]); await settle(); await engine.changed(api.finish(2)); await settle();
    return api.calls.filter(c => c.op === 'download').map(c => c.filename.split('/').at(-1));
  };
  assert.deepEqual(await run(load(['download-store.js', 'download-paths.js', 'download-core.js']).LibraryDownloads), ['t1.epub', 't3.epub'], 'the held file never starts');
  // The session is checked when work is claimed and again before a transfer starts: both are removed.
  const broken = altered('download-core.js', [['.filter(it => live.has(it.sessionId))', ''], ["if (!session || session.status !== 'active') { move(it, 'queued', { error: null }); await t.put('queue', it); return null; }", "if (!session) { move(it, 'queued', { error: null }); await t.put('queue', it); return null; }"]], ['download-store.js', 'download-paths.js']).LibraryDownloads;
  assert((await run(broken)).includes('t2.epub'), 'the session check is what keeps it held');
});
