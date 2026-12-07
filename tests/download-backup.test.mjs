import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {load, copy} from './download-fixture.mjs';

const ctx = load(['download-paths.js', 'download-backup.js']), B = ctx.LibraryDownloadBackup;
const BUNDLE = '261028_KurtBusieksAstroCityThe30thAnniversaryByImageComics';
const md5 = s => createHash('md5').update(s).digest('hex');
// A provider file with its expected paths under two layouts (the reference tool's and HB's default).
const pf = (key, name, size, o = {}) => ({fileKey: key, fileName: name, expectedSize: size, checksums: {md5: o.md5 ?? null}, format: name.split('.').pop(),
  paths: o.paths ?? [{layout: 'reference', path: `Humble Library/Books/Comics/${o.bundle ?? BUNDLE}/${name}`}, {layout: 'default', path: `Humble Library/Comics/${o.title ?? 'Astro City Bundle'}/${name}`}], names: o.names ?? []});
const local = (path, size, lastModified = 1700000000000) => ({path, size, lastModified});
const states = r => Object.fromEntries([...r.results].map(([k, v]) => [k, v.state]));

test('exact expected paths, whichever folder the user selected', () => {
  const files = [pf('a', 'Astro City Volume 1.pdf', 100), pf('b', 'Astro City Volume 2.pdf', 200)];
  // The reference tool's own folder (no "Humble Library" level), selected as the root.
  for (const [label, entries, prefix] of [
    ['backup root with any name', [local(`HumbleBundles_New/Books/Comics/${BUNDLE}/Astro City Volume 1.pdf`, 100), local(`HumbleBundles_New/Books/Comics/${BUNDLE}/Astro City Volume 2.pdf`, 200)], ''],
    ['the Humble Library folder', [local(`Humble Library/Books/Comics/${BUNDLE}/Astro City Volume 1.pdf`, 100), local(`Humble Library/Books/Comics/${BUNDLE}/Astro City Volume 2.pdf`, 200)], ''],
    ['a folder above it', [local(`G-drive/Humble Library/Books/Comics/${BUNDLE}/Astro City Volume 1.pdf`, 100), local(`G-drive/Humble Library/Books/Comics/${BUNDLE}/Astro City Volume 2.pdf`, 200)], ''],
    ['a category folder', [local(`Comics/${BUNDLE}/Astro City Volume 1.pdf`, 100), local(`Comics/${BUNDLE}/Astro City Volume 2.pdf`, 200)], 'books/comics'],
    ['one bundle folder', [local(`${BUNDLE}/Astro City Volume 1.pdf`, 100), local(`${BUNDLE}/Astro City Volume 2.pdf`, 200)], `books/comics/${BUNDLE.toLowerCase()}`]]) {
    const r = B.match(B.buildIndex(entries), files);
    assert.deepEqual(copy(states(r)), {a: 'located', b: 'located'}, label);
    assert.equal(r.scope.layout, 'reference', label); assert.equal(r.scope.prefix, prefix, label);
  }
  // HB's default layout is recognized too.
  const d = B.match(B.buildIndex([local('Humble Library/Comics/Astro City Bundle/Astro City Volume 1.pdf', 100)]), files);
  assert.equal(d.results.get('a').state, 'located'); assert.equal(d.scope.layout, 'default');
});
test('a scan of one bundle never marks files elsewhere as missing', () => {
  const files = [pf('a', 'v1.pdf', 100), pf('b', 'v2.pdf', 200), pf('c', 'other.pdf', 300, {bundle: '250101_OtherBundle', title: 'Other'})];
  const r = B.match(B.buildIndex([local(`${BUNDLE}/v1.pdf`, 100)]), files);
  assert.deepEqual(copy(states(r)), {a: 'located', b: 'missing', c: 'unknown'});
  assert.equal(r.results.get('c').reason, 'outside-selected-scope');
  // An incomplete listing (a read error, a cancelled selection) never yields "missing".
  const partial = B.match(B.buildIndex([local(`${BUNDLE}/v1.pdf`, 100)]), files, {complete: false});
  assert.equal(partial.results.get('b').state, 'unknown'); assert.equal(partial.results.get('b').reason, 'listing-incomplete');
  // Without any aligned path the scope is undetermined: nothing is missing.
  const none = B.match(B.buildIndex([local('Random/notes.txt', 5)]), files);
  assert(Object.values(copy(states(none))).every(s => s === 'unknown'));
});
test('a renamed bundle folder: name and size elsewhere is only probable; a checksum confirms it', () => {
  const files = [pf('a', 'Astro City Volume 1.pdf', 100, {md5: md5('A'.repeat(100))})];
  const r = B.match(B.buildIndex([local('Backups/My Astro City copy/Astro City Volume 1.pdf', 100)]), files);
  assert.equal(r.results.get('a').state, 'probable');
  const entry = r.results.get('a').chosen.entry;
  const confirmed = B.resolve(r.results.get('a'), new Map([[entry.id, {md5: md5('A'.repeat(100))}]]));
  assert.equal(confirmed.state, 'located'); assert.equal(confirmed.checksum.result, 'match'); assert.equal(confirmed.checksum.algorithm, 'md5');
  const wrong = B.resolve(r.results.get('a'), new Map([[entry.id, {md5: md5('B'.repeat(100))}]]));
  assert.equal(wrong.state, 'mismatch'); assert.equal(wrong.reason, 'checksum-differs');
});
test('common file names, same sizes and identical contents never identify a file by themselves', () => {
  // Two provider files share a name and size (different bundles): the elsewhere copy is ambiguous.
  const files = [pf('a', 'book.pdf', 500, {bundle: '250101_One', title: 'One'}), pf('b', 'book.pdf', 500, {bundle: '250102_Two', title: 'Two'})];
  const r = B.match(B.buildIndex([local('Loose/book.pdf', 500)]), files);
  assert.deepEqual(copy(states(r)), {a: 'ambiguous', b: 'ambiguous'});
  // The same name in two bundle folders: each provider file gets the copy at its own path.
  const both = B.match(B.buildIndex([local('Humble Library/Books/Comics/250101_One/book.pdf', 500), local('Humble Library/Books/Comics/250102_Two/book.pdf', 500)]), files);
  assert.deepEqual(copy(states(both)), {a: 'located', b: 'located'});
  assert.notEqual(both.results.get('a').chosen.entry.path, both.results.get('b').chosen.entry.path);
  // Size alone: a different name with the right size is unrelated.
  assert.equal(B.match(B.buildIndex([local('Loose/something-else.pdf', 500)]), [files[0]]).results.get('a').state, 'unknown');
  // Same size, different contents at the expected path: located by size, a checksum shows the difference.
  const one = [pf('x', 'v.pdf', 10, {md5: md5('0123456789')})], at = B.match(B.buildIndex([local(`Humble Library/Books/Comics/${BUNDLE}/v.pdf`, 10)]), one).results.get('x');
  assert.equal(B.resolve(at, new Map([[at.chosen.entry.id, {md5: md5('9876543210')}]])).state, 'mismatch');
  // Identical published content in two purchases: the one copy fulfils its own path only.
  const same = md5('same'), twins = [pf('p', 'twin.epub', 4, {md5: same, bundle: '250101_One'}), pf('q', 'twin.epub', 4, {md5: same, bundle: '250102_Two', title: 'Two'})];
  const t = B.match(B.buildIndex([local('Humble Library/Books/Comics/250101_One/twin.epub', 4)]), twins);
  assert.equal(t.results.get('p').state, 'located'); assert.notEqual(t.results.get('q').state, 'located');
  assert.equal(t.results.get('q').equivalentContent.fileKey, 'p');
});
test('same checksum under a different name is still only a candidate until the name or path agrees', () => {
  const files = [pf('a', 'Volume 1.pdf', 100, {md5: md5('x'.repeat(100))})];
  const r = B.match(B.buildIndex([local('Loose/renamed-by-me.pdf', 100)]), files);
  assert.equal(r.results.get('a').state, 'unknown', 'a different name with the right size is not considered');
});
test('partial transfers, temporary and empty files are never counted as copies', () => {
  const files = [pf('a', 'v1.pdf', 100), pf('b', 'v2.pdf', 200)];
  const index = B.buildIndex([local(`${BUNDLE}/v1.pdf.part`, 60), local(`${BUNDLE}/v2.pdf.crdownload`, 10), local(`${BUNDLE}/v2.pdf`, 0), local(`${BUNDLE}/v3.pdf`, 300)]);
  assert.deepEqual(copy(index.partial.map(p => p.reason)), ['partial-transfer', 'partial-transfer']);
  const r = B.match(index, files);
  assert.equal(r.results.get('a').state, 'missing'); assert.notEqual(r.results.get('b').state, 'located');
  // A zero-byte placeholder at the expected path is a size mismatch, never a copy.
  assert.equal(r.results.get('b').state, 'mismatch');
});
test('a browser-renamed EPUB is recognized only with a checksum or an EPUB container check; a real ZIP is not an EPUB', () => {
  const epub = pf('e', 'Synthetic Prose.epub', 492, {md5: md5('epub-bytes'), paths: [{layout: 'default', path: 'Humble Library/Books/Shelf/Synthetic Prose.epub'}], names: ['Synthetic Prose.zip']});
  const zipSupplement = pf('z', 'Synthetic Prose Extras.zip', 492, {md5: md5('zip-bytes'), paths: [{layout: 'default', path: 'Humble Library/Books/Shelf/Synthetic Prose Extras.zip'}]});
  // The recorded browser name, at the expected folder: located by path (the history knows this name).
  const recorded = B.match(B.buildIndex([local('Humble Library/Books/Shelf/Synthetic Prose.zip', 492)]), [epub]);
  assert.equal(recorded.results.get('e').state, 'located');
  // Without a recorded name: a ZIP with the EPUB's stem needs a checksum before it counts.
  const plain = {...epub, names: []}, r = B.match(B.buildIndex([local('Humble Library/Books/Shelf/Synthetic Prose.zip', 492), local('Humble Library/Books/Shelf/Synthetic Prose Extras.zip', 492)]), [plain, zipSupplement]);
  assert.equal(r.results.get('e').state, 'needs-checksum'); assert.equal(r.results.get('e').reason, 'extension-differs');
  assert.equal(r.results.get('z').state, 'located', 'the genuine ZIP keeps its own identity');
  const c = r.results.get('e').chosen.entry;
  assert.equal(B.resolve(r.results.get('e'), new Map([[c.id, {md5: md5('epub-bytes')}]])).state, 'located');
  assert.equal(B.resolve(r.results.get('e'), new Map([[c.id, {md5: md5('zip-bytes')}]])).state, 'mismatch');
  // The container check.
  const head = new Uint8Array(64); head.set([0x50, 0x4b, 3, 4]); head.set(new TextEncoder().encode('mimetypeapplication/epub+zip'), 30);
  assert.equal(B.looksLikeEpub(head), true); head[40] = 0x41; assert.equal(B.looksLikeEpub(head), false);
});
test('multipart files stay distinct; unknown sizes and missing checksums are handled conservatively', () => {
  const parts = [1, 2, 3].map(n => pf('p' + n, `part${n}.zip`, 1000 * n, {paths: [{layout: 'reference', path: `Humble Library/Audio Books/240505_SyntheticAudio/part${n}.zip`}]}));
  const r = B.match(B.buildIndex(parts.slice(0, 2).map((p, i) => local(`Audio Books/240505_SyntheticAudio/part${i + 1}.zip`, 1000 * (i + 1)))), parts);
  assert.deepEqual(copy(states(r)), {p1: 'located', p2: 'located', p3: 'missing'});
  const unknown = pf('u', 'u.pdf', null), at = B.match(B.buildIndex([local(`Humble Library/Books/Comics/${BUNDLE}/u.pdf`, 77)]), [unknown]);
  assert.equal(at.results.get('u').state, 'located', 'an unknown provider size does not block a path match');
  assert.equal(at.results.get('u').chosen.size, 'unknown');
  assert.equal(B.match(B.buildIndex([local('Loose/u.pdf', 77)]), [unknown]).results.get('u').state, 'unknown', 'but never a name-only match');
  assert.deepEqual(copy(B.checksumResult({checksums: {}}, {md5: 'x'})), {algorithm: null, result: 'unavailable'});
});
test('the reference tool state folder, unsafe paths and oversized listings', () => {
  const index = B.buildIndex([local('HumbleBundles_New/_sync_state/download_log.jsonl', 10), local('HumbleBundles_New/_sync_state/verified_files.json', 5), local('../escape.pdf', 1), local('C:/abs.pdf', 1), local('ok/a.pdf', -1), local('ok/b.pdf', 1)]);
  assert.equal(index.ignored, 2); assert.deepEqual(copy(index.ignoredFolders), ['_sync_state']); assert.equal(index.rejected, 3); assert.equal(index.files.length, 1);
  const big = B.buildIndex(Array.from({length: 10}, (_, i) => local(`r/${i}.pdf`, 1)), {limit: 4});
  assert.equal(big.files.length, 4); assert.equal(big.truncated, true);
});
test('earlier checksum verification is reused only within one folder selection, for the same unchanged file and provider checksum', () => {
  const file = {checksums: {md5: 'aa'}}, entry = {path: 'r/a.pdf', size: 10, lastModified: 1700000000000}, key = 'selection-A';
  const prev = {relativePath: 'r/a.pdf', localSize: 10, localModified: 1700000000000, selectionKey: key, checksum: {algorithm: 'md5', result: 'match', expected: 'aa'}};
  assert.equal(B.reusable(prev, entry, file, {selectionKey: key}), true, 'same selection, unchanged');
  assert.equal(B.reusable(prev, entry, file), false, 'no established selection');
  assert.equal(B.reusable(prev, entry, file, {selectionKey: 'selection-B'}), false, 'another folder selection, even with the same paths, sizes and times');
  assert.equal(B.reusable({...prev, selectionKey: null}, entry, file, {selectionKey: key}), false, 'an earlier result without a selection');
  assert.equal(B.reusable(prev, entry, file, {force: true, selectionKey: key}), false, 'a full verification never reuses');
  for (const changed of [{...entry, size: 11}, {...entry, lastModified: 1700000001000}, {...entry, lastModified: 1699999999000}, {...entry, lastModified: null}, {...entry, path: 'r/b.pdf'}]) assert.equal(B.reusable(prev, changed, file, {selectionKey: key}), false, JSON.stringify(changed));
  assert.equal(B.reusable(prev, entry, {checksums: {md5: 'bb'}}, {selectionKey: key}), false, 'the provider published a new checksum');
});
test('a checksum result names the provider checksum it was compared with', () => {
  assert.deepEqual({...B.checksumResult({checksums: {md5: 'AB'}}, {md5: 'ab'})}, {algorithm: 'md5', result: 'match', expected: 'ab'});
  assert.deepEqual({...B.checksumResult({checksums: {md5: 'ab', sha1: 'cd'}}, {md5: 'ab', sha1: 'ce'})}, {algorithm: 'sha1', result: 'mismatch', expected: 'cd'});
  assert.equal(B.checksumResult({checksums: {}}, {md5: 'ab'}).result, 'unavailable');
});
test('summaries partition states, count overlapping evidence separately, and never claim 100% with gaps', () => {
  const rows = [{state: 'located', expectedSize: 100, size: 'match', checksum: {result: 'match'}}, {state: 'located', expectedSize: 100, size: 'match'}, {state: 'missing', expectedSize: 300}, {state: 'unknown', expectedSize: null}];
  const s = B.summarize(rows);
  assert.deepEqual(copy(s.states), {located: 2, missing: 1, unknown: 1}); assert.equal(s.percentFiles, 50); assert.equal(s.percentBytes, 40); assert.equal(s.percentChecksum, 25); assert.equal(s.unknownSize, 1);
  const almost = Array.from({length: 2001}, (_, i) => ({state: i ? 'located' : 'unknown', expectedSize: 1}));
  assert.equal(B.summarize(almost).percentFiles, 99.9);
});
test('large backups: 50,000 local files against 16,500 provider files use lookups, not all pairs', () => {
  const files = [], entries = [];
  for (let i = 0; i < 16500; i++) { const b = '24' + String(i % 900).padStart(4, '0') + '_Bundle' + (i % 900); files.push(pf('f' + i, `title_${i}.epub`, 1000 + i, {bundle: b, title: 'T' + (i % 900)})); if (i % 10) entries.push(local(`Backup/Books/Comics/${b}/title_${i}.epub`, 1000 + i)); }
  for (let i = 0; i < 35000; i++) entries.push(local(`Backup/Unrelated/${i % 300}/file_${i}.bin`, i));
  const t0 = performance.now(), index = B.buildIndex(entries), t1 = performance.now(), r = B.match(index, files), t2 = performance.now();
  const s = B.summarize([...r.results.values()].map(x => ({state: x.state, expectedSize: x.file.expectedSize})));
  assert.equal(s.states.located, 14850); assert.equal(s.states.missing, 1650);
  console.log(`# ${entries.length} local files indexed in ${(t1 - t0).toFixed(0)} ms; 16,500 provider files matched in ${(t2 - t1).toFixed(0)} ms`);
  assert(t2 - t1 < 5000);
});

// Found at library scale in an installed browser: an EPUB missing beside its PDF sibling was reported
// as a different copy of itself.
test("a sibling with the same stem and another format is another file, not a copy that differs", () => {
  const epub = pf("e", "book.epub", 1000, {paths: [{layout: "r", path: "Humble Library/Books/Shelf/book.epub"}]}), pdf = pf("p", "book.pdf", 2000, {paths: [{layout: "r", path: "Humble Library/Books/Shelf/book.pdf"}]});
  const r = B.match(B.buildIndex([local("Backup/Books/Shelf/book.pdf", 2000)]), [epub, pdf]);
  assert.deepEqual(copy(states(r)), {e: "missing", p: "located"});
});
