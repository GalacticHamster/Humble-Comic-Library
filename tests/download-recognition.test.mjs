// Backup recognition of historical purchase folders, intended coverage, recognized folder names and
// purchase dates for organization. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {load, copy, ACCOUNT} from './download-fixture.mjs';

const B = load(['download-backup.js']).LibraryDownloadBackup;
const altered = (file, from, to) => { const s = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'); assert.equal(s.split(from).length, 2, 'negative-control anchor: ' + from); return load([], {}, {[file]: s.replace(from, () => to)}).LibraryDownloadBackup; };
const local = (path, size) => ({path, size, lastModified: 1});
// A provider file with its expected path under the reference layout; folderAt: the purchase folder's index.
const pf = (key, purchaseId, folder, name, size, {md5 = key.padEnd(32, '0'), wanted = true, contentType = 'comic', category = 'Books/Comics'} = {}) => {
  const path = `Humble Library/${category}/${folder}/${name}`;
  return {fileKey: key, purchaseId, contentType, fileName: name, expectedSize: size, checksums: {md5, sha1: null}, wanted, paths: [{layout: 'reference', path, folderAt: path.split('/').indexOf(folder)}], names: []};
};
const states = r => Object.fromEntries([...r.results].map(([k, x]) => [k, x.state]));

test('a purchase folder is recognized whatever its date prefix: dated, another date, legacy 000000_ or none', () => {
  for (const [expected, found] of [['AstroCity', '261028_AstroCity'], ['AstroCity', '000000_AstroCity'], ['200101_AstroCity', '261028_AstroCity'], ['261028_AstroCity', 'AstroCity'], ['261028_AstroCity', '20261028_AstroCity'], ['261028_AstroCity', '2026-10-28_AstroCity']]) {
    const files = [pf('a', 'p1', expected, 'astro1.cbz', 100), pf('b', 'p1', expected, 'astro2.cbz', 200)];
    const r = B.match(B.buildIndex([local(`Backup/Books/Comics/${found}/astro1.cbz`, 100), local(`Backup/Books/Comics/${found}/astro2.cbz`, 200)]), files);
    assert.deepEqual(copy(states(r)), {a: 'located', b: 'located'}, expected + ' vs ' + found);
    assert.equal(r.scope?.layout, 'reference'); assert.equal(r.results.get('a').chosen.folder.name, found);
    assert.equal(r.results.get('a').chosen.exact, expected.toLowerCase() === found.toLowerCase());
  }
  // A file name keeps its digits: 261028_a.cbz is not a.cbz.
  const r = B.match(B.buildIndex([local('Backup/Books/Comics/AstroCity/261028_astro1.cbz', 100)]), [pf('a', 'p1', 'AstroCity', 'astro1.cbz', 100)]);
  assert.notEqual(r.results.get('a').state, 'located');
});
test('negative control: comparing folders with their dates, an undated or differently dated folder is not recognized', () => {
  const broken = altered('download-backup.js', "const folderKey = s => norm(s).replace(DATED, '');", 'const folderKey = s => norm(s);');
  const files = [pf('a', 'p1', 'AstroCity', 'astro1.cbz', 100), pf('b', 'p1', 'AstroCity', 'astro2.cbz', 200)];
  const r = broken.match(broken.buildIndex([local('Backup/Books/Comics/261028_AstroCity/astro1.cbz', 100), local('Backup/Books/Comics/261028_AstroCity/astro2.cbz', 200)]), files);
  assert.deepEqual(copy(states(r)), {a: 'probable', b: 'probable'});
});
test('repeated purchases of one bundle stay ambiguous unless exactly one dated folder matches each', () => {
  // Same name, same contents: two purchases expect the same file in folders that differ only by date.
  const two = (da, db) => [pf('a', 'p1', da, 'issue1.cbz', 100, {md5: 'f'.repeat(32)}), pf('b', 'p2', db, 'issue1.cbz', 100, {md5: 'f'.repeat(32)})];
  // One local copy, dates unknown: either purchase could own it.
  let r = B.match(B.buildIndex([local('Backup/Books/Comics/261028_Valiant/issue1.cbz', 100)]), two('Valiant', 'Valiant_ab12cd'.replace('_ab12cd', '')));
  assert.deepEqual(copy(states(r)), {a: 'ambiguous', b: 'ambiguous'});
  // Two local folders with the purchases' own dates: each is its purchase's copy.
  const both = [local('Backup/Books/Comics/200101_Valiant/issue1.cbz', 100), local('Backup/Books/Comics/210101_Valiant/issue1.cbz', 100)];
  r = B.match(B.buildIndex(both), two('200101_Valiant', '210101_Valiant'));
  assert.deepEqual(copy(states(r)), {a: 'located', b: 'located'});
  assert.equal(r.results.get('a').chosen.entry.path, 'Backup/Books/Comics/200101_Valiant/issue1.cbz');
  assert.equal(r.results.get('b').chosen.entry.path, 'Backup/Books/Comics/210101_Valiant/issue1.cbz');
  // Two local folders whose dates match neither purchase: still ambiguous, never guessed.
  r = B.match(B.buildIndex([local('Backup/Books/Comics/190101_Valiant/issue1.cbz', 100), local('Backup/Books/Comics/190202_Valiant/issue1.cbz', 100)]), two('200101_Valiant', '210101_Valiant'));
  assert.deepEqual(copy(states(r)), {a: 'ambiguous', b: 'ambiguous'});
  // Negative control: without the date preference, the dated folders would be ambiguous too.
  const broken = altered('download-backup.js', "(['path', 'path-renamed'].includes(c.rank) && !c.exact ? 0.5 : 0)", '0');
  r = broken.match(broken.buildIndex(both), two('200101_Valiant', '210101_Valiant'));
  assert.deepEqual(copy(states(r)), {a: 'ambiguous', b: 'ambiguous'});
});
test('identical contents in another purchase’s folder are equivalent content, not this purchase’s copy', () => {
  const md5 = 'e'.repeat(32), files = [pf('a', 'p1', 'BundleA', 'shared.pdf', 500, {md5}), pf('b', 'p2', 'BundleB', 'shared.pdf', 500, {md5})];
  const r = B.match(B.buildIndex([local('Backup/Books/Comics/BundleA/shared.pdf', 500)]), files);
  assert.equal(r.results.get('a').state, 'located');
  assert.notEqual(r.results.get('b').state, 'located');
  assert.equal(r.results.get('b').equivalentContent?.fileKey, 'a');
});

test('nothing is missing until the person confirms what the folder should contain', () => {
  const files = [pf('a', 'p1', 'BundleA', 'a1.cbz', 100), pf('b', 'p1', 'BundleA', 'a2.cbz', 200), pf('c', 'p2', 'BundleB', 'b1.epub', 300, {contentType: 'book'}), pf('d', 'p3', 'BundleC', 'c1.pdf', 400, {wanted: false}),
    pf('e', 'p3', 'BundleC', 'empty.pdf', 0)];
  const r = B.match(B.buildIndex([local('Backup/Books/Comics/BundleA/a1.cbz', 100), local('Backup/Books/Comics/BundleC/x.txt', 1), local('Backup/Books/Comics/BundleZ/z.cbz', 9), local('Backup/Books/Comics/BundleA/zz.cbz', 9)]), files);
  // Matching alone finds the recognized place and the files absent from it.
  assert.equal(r.scope?.prefix, '');
  const rows = [...r.results.values()].map(x => ({fileKey: x.file.fileKey, purchaseId: x.file.purchaseId, contentType: x.file.contentType, wanted: x.file.wanted, expectedSize: x.file.expectedSize, state: x.state, reason: x.reason}));
  assert.deepEqual(rows.filter(x => x.state === 'missing').map(x => x.fileKey), ['b', 'c', 'd', 'e']);
  const missing = c => B.applyCoverage(rows, c).filter(x => x.state === 'missing').map(x => x.fileKey);
  assert.deepEqual(missing(undefined), [], 'default: some of the library, extent unknown');
  assert.deepEqual(missing({mode: 'partial'}), []);
  assert.deepEqual(missing({mode: 'complete'}), ['b', 'c'], 'preferred formats only; an empty provider file is never missing');
  assert.deepEqual(missing({mode: 'complete', formats: 'all'}), ['b', 'c', 'd']);
  assert.deepEqual(missing({mode: 'categories', categories: ['book']}), ['c']);
  assert.deepEqual(missing({mode: 'categories', categories: []}), [], 'no category chosen is partial');
  assert.deepEqual(missing({mode: 'purchases'}), ['b'], 'only purchases with a file found here');
  const covered = B.applyCoverage(rows, {mode: 'complete'});
  assert(covered.filter(x => x.state === 'missing').every(x => x.coverage === 'confirmed'));
  assert.equal(covered.find(x => x.fileKey === 'e').reason, 'provider-empty-file');
  assert.equal(B.applyCoverage(rows, {}).find(x => x.fileKey === 'c').reason, 'outside-confirmed-coverage');
  assert.deepEqual(copy(B.normalizeCoverage({mode: 'bogus'})), {mode: 'partial', categories: [], formats: 'preferred'});
});

test('recognized purchase folders: one folder per purchase, used by no other purchase', () => {
  const row = (purchaseId, name, parent = 'Backup/Books/Comics', extra = {}) => ({purchaseId, state: 'located', match: 'expected-path', folder: {name, parent}, layout: 'reference', ...extra});
  const found = B.recognizedFolders([row('p1', '261028_AstroCity'), row('p1', '261028_AstroCity'), row('p2', 'Valiant'), row('p3', 'Valiant'), row('p4', 'X'), row('p4', 'Y'),
    row('p5', 'Solo', 'Backup/Books/Comics', {state: 'probable'}), row('p6', 'Six'), {purchaseId: 'p6', state: 'located', match: 'expected-path', folder: null, layout: 'reference'}]);
  assert.deepEqual(copy(found), [{purchaseId: 'p1', folder: '261028_AstroCity', parent: 'Backup/Books/Comics', layout: 'reference', files: 2}]);
});

// ------------------------------------------------------------ purchase dates for organization
const SCOPE = {principalId: 'principal-A', userId: 'hub-A'};
const ctx = load(['library-entitlements.js', 'library-browser.js', 'download-paths.js', 'download-core.js', 'download-humble.js']), H = ctx.HumbleDownloads, P = ctx.LibraryDownloadPaths;
const ob = (nativeId, title, parentId, parentTitle) => ({scope: SCOPE, namespace: 'download_drm_free', nativeId, title, parentId, parentTitle, source: 'authenticated-humble-library',
  observedAt: '2026-11-01T00:00:00.000Z', firstObservedAt: '2026-11-01T00:00:00.000Z', delivery: {platforms: ['ebook'], formats: ['cbz']},
  eligibility: {expired: false, preOrdered: false, outOfStock: false, redeemable: true, directRedeem: false, parentPreOrder: false, revoked: null, temporaryAccess: null, giftStatus: 'unassigned', parentType: 'bundle', integration: 'none', redemptionGroups: 'none',
    unavailableBefore: {state: 'none', value: null}, unavailableAfter: {state: 'none', value: null}, redeemedAt: {state: 'none', value: null}}});
const titles = ['Issue 1', 'Issue 2', 'Issue 3', 'Issue 4'];
const order = (key, bundle, at, list = titles) => ({items: list.map(title => ({title, kind: 'comic', source: 'humble', purchaseKey: key, sourceBundle: bundle, purchasedAt: at})), summary: {purchaseKey: key, sourceBundle: bundle, purchasedAt: at, itemCount: list.length}});
const state = (natives, orders) => ({humbleAccountId: ACCOUNT, historicalLibraryItems: [], mediaTypeOverrides: {}, libraryItems: orders.flatMap(o => o.items), purchaseSummaries: orders.map(o => o.summary),
  libraryEntitlements: {version: 1, scopes: [{...SCOPE, localAccountId: ACCOUNT, profileLabel: '', lastScan: null, sync: null, observations: natives.flatMap(([parentId, name, list = titles]) => list.map((t, i) => ob(parentId + '-' + i, t, parentId, name)))}]}});
const datesOf = inv => Object.fromEntries(inv.purchases.map(p => [p.purchaseId, [p.purchasedAt, p.folderDate, p.dateSource]]));

test('a native purchase takes the date of the historical order it is confidently associated with', () => {
  const inv = H.inventory(state([['n1', 'Humble Comics Bundle: Astro City']], [order('ORDER1', 'Humble Comics Bundle: Astro City', '2026-10-28T14:52:08.000Z')]));
  assert.deepEqual(copy(datesOf(inv)), {n1: ['2026-10-28T14:52:08.000Z', '2026-10-28T14:52:08.000Z', 'historical-order']});
  assert.equal(P.bundleFolder({...inv.purchases[0], purchasedAt: inv.purchases[0].folderDate}, P.normalizeOrganization({preset: 'reference-compatible'})), '261028_AstroCity');
  // Link signing and metadata reads skip the association.
  assert.deepEqual(copy(datesOf(H.inventory(state([['n1', 'Humble Comics Bundle: Astro City']], [order('ORDER1', 'Humble Comics Bundle: Astro City', '2026-10-28T14:52:08.000Z')]), {dates: false}))), {n1: [null, null, null]});
});
test('repeat purchases: an organization date from one of the identical orders, never a purchase date', () => {
  const inv = H.inventory(state([['n1', 'Valiant Free Issues'], ['n2', 'Valiant Free Issues']], [order('O1', 'Valiant Free Issues', '2020-01-01T00:00:00.000Z'), order('O2', 'Valiant Free Issues', '2021-01-01T00:00:00.000Z')]));
  const d = datesOf(inv);
  assert.deepEqual([d.n1[0], d.n2[0]], [null, null], 'no purchase date');
  assert.deepEqual([d.n1[2], d.n2[2]], ['historical-order-repeat', 'historical-order-repeat']);
  assert.deepEqual([d.n1[1], d.n2[1]].sort(), ['2020-01-01T00:00:00.000Z', '2021-01-01T00:00:00.000Z'], 'each repeat gets one of the orders’ dates');
});
test('an ambiguous or conflicting association gives no date, and no date means no prefix', () => {
  // Two native purchases could be the one historical order: neither is dated.
  let inv = H.inventory(state([['n1', 'Valiant Free Issues'], ['n2', 'Valiant Free Issues']], [order('O1', 'Valiant Free Issues', '2020-01-01T00:00:00.000Z')]));
  assert.deepEqual(copy(datesOf(inv)), {n1: [null, null, null], n2: [null, null, null]});
  // The same name with clearly different contents is another purchase.
  inv = H.inventory(state([['n1', 'Monthly Bundle']], [order('O1', 'Monthly Bundle', '2020-01-01T00:00:00.000Z', ['Other 1', 'Other 2', 'Other 3', 'Other 4'])]));
  assert.deepEqual(copy(datesOf(inv)), {n1: [null, null, null]});
  assert.equal(P.bundleFolder({...inv.purchases[0], purchasedAt: null}, P.normalizeOrganization({preset: 'reference-compatible'})), 'MonthlyBundle');
});
test('negative control: without the reconciliation, historical dates would be lost', () => {
  const s = fs.readFileSync(new URL('../download-humble.js', import.meta.url), 'utf8'), from = "if (!B?.buildGroups || !B.reconcile || !(state.purchaseSummaries?.length || state.libraryItems?.length)) return out;";
  assert.equal(s.split(from).length, 2);
  const broken = load(['library-entitlements.js', 'library-browser.js', 'download-paths.js', 'download-core.js'], {}, {'download-humble.js': s.replace(from, 'return out;')}).HumbleDownloads;
  assert.deepEqual(copy(datesOf(broken.inventory(state([['n1', 'Humble Comics Bundle: Astro City']], [order('ORDER1', 'Humble Comics Bundle: Astro City', '2026-10-28T14:52:08.000Z')])))), {n1: [null, null, null]});
});

// ------------------------------------------------------------ checksum-only recognition and shared content
const resolved = (r, digests) => Object.fromEntries([...r.results].map(([k, x]) => { const y = B.resolve(x, digests); return [k, [y.state, y.reason]]; }));
const digestsFor = (r, md5ByPath) => new Map([...new Set([...r.results.values()].flatMap(x => x.candidates.map(c => c.entry)))].filter(e => md5ByPath[e.path]).map(e => [e.id, {md5: md5ByPath[e.path]}]));
test('a full check identifies a renamed file by size and published checksum; a quick check does not', () => {
  const files = [pf('a', 'p1', 'AstroCity', 'astro1.cbz', 1234, {md5: 'a'.repeat(32)})];
  const index = B.buildIndex([local('Backup/My Comics/Astro City #1 (2026).cbz', 1234), local('Backup/Other/unrelated.cbz', 999)]);
  assert.equal(B.match(index, files).results.get('a').state, 'unknown', 'quick: an equal size proves nothing');
  const r = B.match(index, files, {bySize: true});
  assert.deepEqual([r.results.get('a').state, r.results.get('a').reason], ['needs-checksum', 'size-only']);
  assert.deepEqual(copy(resolved(r, digestsFor(r, {'Backup/My Comics/Astro City #1 (2026).cbz': 'a'.repeat(32)}))), {a: ['located', 'checksum-only']});
  // Another file of that size: not a damaged copy, just not this file.
  assert.deepEqual(copy(resolved(r, digestsFor(r, {'Backup/My Comics/Astro City #1 (2026).cbz': 'b'.repeat(32)}))), {a: ['unknown', 'scope-undetermined']});
});
test('checksum-only recognition: claimed files are never offered, every file of a size is a candidate once, and digests tell provider files apart', () => {
  const files = [pf('a', 'p1', 'AstroCity', 'astro1.cbz', 1234), pf('b', 'p1', 'AstroCity', 'astro2.cbz', 1234)];
  // The only local file of that size is astro2.cbz itself: it is never offered to astro1.
  let r = B.match(B.buildIndex([local('Backup/x/astro2.cbz', 1234)]), files, {bySize: true});
  assert.notEqual(r.results.get('a').reason, 'size-only');
  // Four local files of one size: all are candidates; the digest picks the right one.
  const many = [1, 2, 3, 4].map(i => local(`Backup/x/renamed${i}.cbz`, 777));
  r = B.match(B.buildIndex(many), [pf('c', 'p1', 'AstroCity', 'astro3.cbz', 777, {md5: 'd'.repeat(32)})], {bySize: true});
  assert.equal(r.results.get('c').candidates.length, 4);
  assert.deepEqual(copy(resolved(r, digestsFor(r, {'Backup/x/renamed3.cbz': 'd'.repeat(32), 'Backup/x/renamed1.cbz': 'e'.repeat(32)}))), {c: ['located', 'checksum-only']});
  // Two provider files of one size with different checksums: each gets its own local file.
  const two = [pf('x', 'p1', 'A', 'one.cbz', 555, {md5: '1'.repeat(32)}), pf('y', 'p2', 'B', 'two.cbz', 555, {md5: '2'.repeat(32)})];
  r = B.match(B.buildIndex([local('Backup/q/first.cbz', 555), local('Backup/q/second.cbz', 555)]), two, {bySize: true});
  const got = Object.fromEntries([...r.results].map(([k, x]) => { const y = B.resolve(x, digestsFor(r, {'Backup/q/first.cbz': '1'.repeat(32), 'Backup/q/second.cbz': '2'.repeat(32)})); return [k, [y.state, y.reason, y.chosen?.entry.path]]; }));
  assert.deepEqual(copy(got), {x: ['located', 'checksum-only', 'Backup/q/first.cbz'], y: ['located', 'checksum-only', 'Backup/q/second.cbz']});
});
test('identical content of two purchases confirmed by checksum stays ambiguous: neither purchase owns the copy', () => {
  const md5 = 'c'.repeat(32), files = [pf('a', 'p1', '200101_ValiantFree', 'xo1.cbz', 500, {md5}), pf('b', 'p2', '210101_ValiantFree', 'xo1.cbz', 500, {md5})];
  const r = B.match(B.buildIndex([local('Backup/Elsewhere/xo1.cbz', 500)]), files);
  assert.deepEqual(copy(states(r)), {a: 'ambiguous', b: 'ambiguous'});
  assert.deepEqual(copy(resolved(r, digestsFor(r, {'Backup/Elsewhere/xo1.cbz': md5}))), {a: ['ambiguous', 'content-confirmed-shared'], b: ['ambiguous', 'content-confirmed-shared']});
  // Size-only: one renamed copy offered to two provider files with the same content.
  const r2 = B.match(B.buildIndex([local('Backup/Elsewhere/renamed.cbz', 500)]), [pf('c', 'p1', 'A', 'one.cbz', 500, {md5}), pf('d', 'p2', 'B', 'two.cbz', 500, {md5})], {bySize: true});
  assert.deepEqual(copy(resolved(r2, digestsFor(r2, {'Backup/Elsewhere/renamed.cbz': md5}))), {c: ['ambiguous', 'content-confirmed-shared'], d: ['ambiguous', 'content-confirmed-shared']});
  // Two local copies of one purchase's file: confirmed, and that purchase's own.
  const r3 = B.match(B.buildIndex([local('Backup/A/solo.cbz', 400), local('Backup/B/solo.cbz', 400)]), [pf('e', 'p3', 'Solo', 'solo.cbz', 400, {md5: 'e'.repeat(32)})]);
  assert.deepEqual(copy(resolved(r3, digestsFor(r3, {'Backup/A/solo.cbz': 'e'.repeat(32), 'Backup/B/solo.cbz': 'e'.repeat(32)}))), {e: ['located', 'name-and-size-elsewhere']});
});
test('negative control: without the shared-content rule, one copy would be assigned to both purchases', () => {
  const broken = altered('download-backup.js', 'const own = verified.filter(c => !r.shared?.has(c.entry.id));', 'const own = verified;');
  const md5 = 'c'.repeat(32), files = [pf('a', 'p1', '200101_ValiantFree', 'xo1.cbz', 500, {md5}), pf('b', 'p2', '210101_ValiantFree', 'xo1.cbz', 500, {md5})];
  const r = broken.match(broken.buildIndex([local('Backup/Elsewhere/xo1.cbz', 500)]), files);
  const out = Object.fromEntries([...r.results].map(([k, x]) => [k, broken.resolve(x, new Map([...new Set([...r.results.values()].flatMap(y => y.candidates.map(c => c.entry)))].map(e => [e.id, {md5}]))).state]));
  assert.deepEqual(copy(out), {a: 'located', b: 'located'});
});
test('an older version or another format of a file is named in the reason but never counts as the file', () => {
  const files = [pf('a', 'p1', 'TheBoys', 'theboys_vol8.cbz', 1000), pf('b', 'p1', 'TheBoys', 'electronics.pdf', 2000)];
  const r = B.match(B.buildIndex([local('Old/Comics/TheBoys/EPUB/theboys_vol8.epub', 900), local('Old/Books/electronics.pdf', 1999)]), files);
  assert.deepEqual(copy(Object.fromEntries([...r.results].map(([k, x]) => [k, [x.state, x.reason]]))), {a: ['unknown', 'other-format'], b: ['unknown', 'older-version']});
  // A full check does not read them either: they are never candidates.
  const full = B.match(B.buildIndex([local('Old/Comics/TheBoys/EPUB/theboys_vol8.epub', 900), local('Old/Books/electronics.pdf', 1999)]), files, {bySize: true});
  assert.deepEqual(copy([...full.results.values()].map(x => x.candidates.length)), [0, 0]);
});
test('a full check confirms a copy whose size differs from an out-of-date provider size by its checksum', () => {
  const md5 = '7'.repeat(32), files = [pf('a', 'p1', 'AstroCity', 'astro1.cbz', 1000, {md5})];
  const r = B.match(B.buildIndex([local('Backup/Books/Comics/AstroCity/astro1.cbz', 1010)]), files);
  assert.deepEqual([r.results.get('a').state, r.results.get('a').reason], ['mismatch', 'size-differs']);
  assert.deepEqual(copy(resolved(r, digestsFor(r, {'Backup/Books/Comics/AstroCity/astro1.cbz': md5}))), {a: ['located', 'provider-size-outdated']});
  assert.deepEqual(copy(resolved(r, digestsFor(r, {'Backup/Books/Comics/AstroCity/astro1.cbz': '8'.repeat(32)}))), {a: ['mismatch', 'checksum-differs']});
});
