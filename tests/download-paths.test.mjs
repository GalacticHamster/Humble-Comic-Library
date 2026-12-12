import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {load} from './download-fixture.mjs';
import {spotlight} from './download-purchase-fixture.mjs';

// The reference backup tool, when present beside this repository (or at HB_REFERENCE_DIR).
const REFERENCE = process.env.HB_REFERENCE_DIR ?? fileURLToPath(new URL('../../HB-sync', import.meta.url));

const P = load(['download-paths.js']).LibraryDownloadPaths;
const ASTRO = {purchaseId: 'p-astro', title: "Humble Comics Bundle: Kurt Busiek's Astro City: The 30th Anniversary by Image Comics", purchasedAt: '2026-10-28T15:04:05.000Z', itemKinds: {comic: 12}};
const file = (n, o = {}) => ({fileKey: `humble:i${n}:f${n}`, itemId: `i${n}`, itemTitle: `Astro City Volume ${n}`, contentType: 'comic', format: 'pdf', fileName: `Astro City Volume ${n}.pdf`, ...o});

test('the compact dated folder reproduces the reference convention exactly', () => {
  const policy = P.normalizeOrganization({preset: 'reference-compatible'});
  assert.equal(P.bundleFolder(ASTRO, policy), '261028_KurtBusieksAstroCityThe30thAnniversaryByImageComics');
  const {paths} = P.purchasePaths({files: [file(1)], purchase: ASTRO, policy, folder: P.bundleFolder(ASTRO, policy)});
  assert.equal(paths.get('humble:i1:f1'), 'Humble Library/Books/Comics/261028_KurtBusieksAstroCityThe30thAnniversaryByImageComics/Astro City Volume 1.pdf');
});
test('the compact folder matches the Python reference implementation on the same inputs', {skip: !hasPython() && 'Python is not available'}, () => {
  const titles = [ASTRO.title, "Humble Book Bundle: O'Reilly's Machine Learning 2.0", 'Humble Tech Book Bundle: Café Society & Résumés', 'Humble Bundle: 2000 AD — The Ultimate Collection', "Encore: A 'Quoted' Title's Bundle", 'humble manga bundle: lower case prefix', 'Sweet’s Apostrophe'];
  const py = JSON.parse(execFileSync('python', ['-I', '-c', `
import json, re, sys, unicodedata
sys.path.insert(0, ${JSON.stringify(REFERENCE)})
from hb_sync import make_bundle_slug
print(json.dumps([make_bundle_slug(t) for t in json.loads(sys.argv[1])]))`, JSON.stringify(titles)], {encoding: 'utf8'}));
  const policy = P.normalizeOrganization({preset: 'reference-compatible', date: 'none'});
  assert.deepEqual(titles.map(t => P.bundleFolder({title: t, purchasedAt: null}, policy)), py);
});
function hasPython() { try { execFileSync('python', ['-I', '-c', 'import sys; sys.path.insert(0, sys.argv[1]); import hb_sync', REFERENCE], {stdio: 'ignore'}); return true; } catch { return false; } }

test('the five layouts', () => {
  const folder = '261028_KurtBusieksAstroCityThe30thAnniversaryByImageComics', f = file(1);
  const path = layout => P.purchasePaths({files: [f], purchase: ASTRO, policy: P.normalizeOrganization({preset: 'compact-dated', layout}), folder}).paths.get(f.fileKey);
  assert.equal(path('type-bundle'), `Humble Library/Comics/${folder}/Astro City Volume 1.pdf`);
  assert.equal(path('bundle'), `Humble Library/${folder}/Astro City Volume 1.pdf`);
  assert.equal(path('year-type-bundle'), `Humble Library/2026/Comics/${folder}/Astro City Volume 1.pdf`);
  assert.equal(path('type-bundle-title'), `Humble Library/Comics/${folder}/Astro City Volume 1/Astro City Volume 1.pdf`);
  assert.match(path('type'), /^Humble Library\/Comics\/Astro City Volume 1 \[[0-9a-f]{14}\]\.pdf$/u);
});
test('date formats, the literal calendar date, and unknown dates', () => {
  const d = P.calendarDate('2026-10-28T23:59:59.999Z');
  assert.deepEqual(['YYMMDD', 'YYYYMMDD', 'YYYY-MM-DD', 'none'].map(f => P.formatDate(d, f)), ['261028', '20261028', '2026-10-28', null]);
  // Near midnight UTC, and with offsets: the written date is used, never shifted by the local zone.
  assert.equal(P.formatDate(P.calendarDate('2026-12-31T23:30:00-08:00'), 'YYYY-MM-DD'), '2026-12-31');
  assert.equal(P.formatDate(P.calendarDate('2027-01-01T00:10:00+14:00'), 'YYYY-MM-DD'), '2027-01-01');
  assert.equal(P.formatDate(P.calendarDate('2024-02-29'), 'YYMMDD'), '240229');
  for (const bad of [null, '', 'yesterday', '2023-02-29T00:00:00Z', '2026-13-01', '1969-12-31']) assert.equal(P.calendarDate(bad), null, String(bad));
  const undated = {...ASTRO, purchasedAt: null};
  // Without a known date the folder has no date prefix; the older tool's zero date is still available explicitly.
  assert.equal(P.bundleFolder(undated, P.normalizeOrganization({preset: 'reference-compatible'})), 'KurtBusieksAstroCityThe30thAnniversaryByImageComics');
  assert.equal(P.bundleFolder(undated, P.normalizeOrganization({preset: 'reference-compatible', undated: 'zeros'})), '000000_KurtBusieksAstroCityThe30thAnniversaryByImageComics');
  assert.equal(P.bundleFolder(undated, P.normalizeOrganization({preset: 'compact-dated'})), 'KurtBusieksAstroCityThe30thAnniversaryByImageComics');
  assert.equal(P.bundleFolder(undated, P.normalizeOrganization({preset: 'compact-dated', date: 'YYYY-MM-DD', undated: 'zeros'})), '0000-00-00_KurtBusieksAstroCityThe30thAnniversaryByImageComics');
  const year = P.purchasePaths({files: [file(1)], purchase: undated, policy: P.normalizeOrganization({layout: 'year-type-bundle'}), folder: 'X'}).paths.get('humble:i1:f1');
  assert.equal(year, 'Humble Library/Undated/Comics/X/Astro City Volume 1.pdf');
});
test('bundle naming styles', () => {
  const t = {title: ASTRO.title, purchasedAt: ASTRO.purchasedAt}, name = (bundleName, o = {}) => P.bundleFolder(t, P.normalizeOrganization({date: 'YYMMDD', bundleName, stripPrefix: true, ...o}));
  assert.equal(name('compact'), '261028_KurtBusieksAstroCityThe30thAnniversaryByImageComics');
  assert.equal(name('underscore'), '261028_Kurt_Busieks_Astro_City_The_30th_Anniversary_By_Image_Comics');
  assert.equal(name('hyphen'), '261028_Kurt-Busieks-Astro-City-The-30th-Anniversary-By-Image-Comics');
  assert.equal(name('readable'), "261028 Kurt Busiek's Astro City_ The 30th Anniversary by Image Comics");
  assert.equal(name('readable', {stripPrefix: false, date: 'none'}), "Humble Comics Bundle_ Kurt Busiek's Astro City_ The 30th Anniversary by Image Comics");
  // A title with nothing in ASCII keeps its readable form rather than becoming empty.
  assert.equal(P.bundleFolder({title: '進撃の巨人 バンドル', purchasedAt: null}, P.normalizeOrganization({bundleName: 'compact'})), '進撃の巨人 バンドル');
});
test('file names: the provider name is kept by default; compact changes the stem, never the extension', () => {
  const f = file(1, {fileName: "Astro City: Vol. 1 (2026) – Deluxe.EPUB"});
  const name = fileName => P.purchasePaths({files: [f], purchase: ASTRO, policy: P.normalizeOrganization({fileName}), folder: 'B'}).paths.get(f.fileKey).split('/').at(-1);
  assert.equal(name('provider'), 'Astro City_ Vol. 1 (2026) – Deluxe.EPUB');
  assert.equal(name('compact'), 'AstroCityVol12026Deluxe.EPUB');
  assert.equal(P.fileName('archive.tar.gz'), 'archive.tar.gz'); assert.equal(P.fileName('book.epub'), 'book.epub');
});
test('distinct files with one name stay distinct and stable whatever else is planned', () => {
  const a = file(1, {fileName: 'issue.cbz', itemTitle: 'Issue One'}), b = file(2, {fileName: 'issue.cbz', itemTitle: 'Issue Two'}), c = file(3, {fileName: 'issue.cbz', itemTitle: 'Issue One'});
  const policy = P.normalizeOrganization({}), all = P.purchasePaths({files: [a, b, c], purchase: ASTRO, policy, folder: 'B'}).paths;
  assert.equal(new Set(all.values()).size, 3, 'no two files share a path');
  assert.equal(all.get(a.fileKey).split('/').at(-2), 'Issue One'); assert.equal(all.get(b.fileKey).split('/').at(-2), 'Issue Two');
  assert.match(all.get(c.fileKey), /Issue One\/issue \[[0-9a-f]{14}\]\.cbz$/u);
  // Order of input never changes the result.
  assert.deepEqual([...P.purchasePaths({files: [c, b, a], purchase: ASTRO, policy, folder: 'B'}).paths].sort(), [...all].sort());
});
test('unsafe names: reserved device names, traversal, invalid characters, trailing dots, Unicode forms and length', () => {
  assert.equal(P.segment('CON'), '_CON'); assert.equal(P.segment('com1.txt'), '_com1.txt'); assert.equal(P.segment('..'), 'Untitled');
  assert.equal(P.segment('a/b\\c:d*e?f"g<h>i|j'), 'a_b_c_d_e_f_g_h_i_j'); assert.equal(P.segment('Title. . '), 'Title');
  assert.equal(P.segment('Cafe\u0301'), 'Café'); assert.equal(P.pathKey('Café'), P.pathKey('CAFE\u0301'.normalize('NFC').toLowerCase()));
  assert.throws(() => P.joinPath(['a', '..', 'b'])); assert.throws(() => P.joinPath(['a', 'b.']));
  const long = {title: 'A very long bundle title '.repeat(12), purchasedAt: '2026-01-02'}, policy = P.normalizeOrganization({date: 'YYYY-MM-DD'});
  const folder = P.bundleFolder(long, policy), f = file(1, {fileName: 'x'.repeat(140) + '.pdf', itemTitle: 'T'.repeat(90)});
  const path = P.purchasePaths({files: [f], purchase: long, policy: P.normalizeOrganization({date: 'YYYY-MM-DD', layout: 'type-bundle-title'}), folder}).paths.get(f.fileKey);
  assert([...path].length <= P.LIMITS.path, path.length); assert.match(path, /\/x{10,}.*\.pdf$/u, 'the readable stem and extension are retained'); assert(path.startsWith('Humble Library/Comics/2026-01-02 '));
  // A useful title within the limits is not cut short.
  assert.equal(P.bundleFolder({title: 'B'.repeat(90), purchasedAt: null}, P.normalizeOrganization({})), 'B'.repeat(90));
});
test('a long custom root and long common stems fit without losing distinct files or extensions', () => {
  const policy = P.normalizeOrganization({layout: 'type-bundle-title', root: 'Backup library '.repeat(20)});
  const a = file(1, {fileName: 'Same very long name '.repeat(10) + 'A.pdf', itemTitle: 'Large title '.repeat(10)});
  const b = file(2, {fileName: 'Same very long name '.repeat(10) + 'B.pdf', itemTitle: a.itemTitle});
  const paths = P.purchasePaths({files: [a, b], purchase: ASTRO, policy, folder: 'Very long purchase '.repeat(10)}).paths;
  assert.equal(paths.size, 2);
  assert.equal(new Set(paths.values()).size, 2);
  for (const path of paths.values()) assert(P.validRelativePath(path) && path.endsWith('.pdf'), path);
});
test('policies are validated; folder-affecting settings decide the policy key, file naming does not', () => {
  assert.throws(() => P.normalizeOrganization({layout: 'everything'})); assert.throws(() => P.normalizeOrganization({date: 'DD/MM'})); assert.throws(() => P.normalizeOrganization({root: '..'}));
  assert.equal(P.normalizeOrganization({root: 'My Books'}).root, 'My Books');
  const a = P.normalizeOrganization({preset: 'compact-dated'}), b = P.normalizeOrganization({preset: 'compact-dated', fileName: 'compact'}), c = P.normalizeOrganization({preset: 'compact-dated', layout: 'bundle'});
  assert.equal(P.policyKey(a), P.policyKey(b)); assert.notEqual(P.policyKey(a), P.policyKey(c));
});
test('reference categories follow the reference conventions; the flat type layout can follow the file', () => {
  const ref = P.normalizeOrganization({preset: 'reference-compatible'}), cat = (kinds, title = 'Bundle') => P.categoryOf({contentType: 'book'}, {title, itemKinds: kinds}, 'reference').join('/');
  assert.equal(cat({audiobook: 3, book: 3}), 'Audio Books'); assert.equal(cat({comic: 2, book: 2}), 'Books/Comics'); assert.equal(cat({book: 5, comic: 1}), 'Books/Books');
  assert.equal(cat({book: 5}, 'Humble Book Bundle: Hellboy Library'), 'Books/Comics'); assert.equal(ref.categories, 'reference');
  assert.equal(P.categoryOf({contentType: 'game'}, {itemKinds: {game: 2}}, 'reference').join('/'), 'Games', 'no reference category: the file type is used');
  assert.equal(P.categoryOf({contentType: 'audiobook'}, {itemKinds: {book: 9, audiobook: 1}}, 'type').join('/'), 'Audiobooks');
});
test('purchase layout uses one Comics folder for all 45 Spotlight titles, including PDF-only titles', () => {
  const files = spotlight.items.flatMap(([itemId, itemTitle, formats]) => formats.map(([format, fileName, expectedSize]) => ({
    fileKey: fileName, itemId, itemTitle, fileName, expectedSize, format: format.toLowerCase(), contentType: formats.length === 2 ? 'comic' : 'book'
  })));
  const purchase = {purchaseId: 'spotlight', title: spotlight.title, items: spotlight.items.map(([itemId, , formats]) => ({itemId, admitted: true, contentType: formats.length === 2 ? 'comic' : 'book'})), itemKinds: {book: 38, comic: 7}};
  const paths = (layout, legacy = false) => P.purchasePaths({files, purchase, policy: P.normalizeOrganization({layout}), folder: spotlight.title, legacy}).paths;
  assert.equal(files.length, 52);
  assert.ok([...paths('type-bundle').values()].every(p => p.startsWith(`Humble Library/Comics/${spotlight.title}/`)));
  assert.equal([...paths('type-bundle', true).values()].filter(p => p.includes('/Books/')).length, 38);
  assert.equal([...paths('type').values()].filter(p => p.includes('/Books/')).length, 38);
  assert.ok([...paths('bundle').values()].every(p => p.startsWith(`Humble Library/${spotlight.title}/`)));
});
test('conventional books, audiobooks and mixed-media purchases have distinct purchase folders', () => {
  const item = contentType => ({admitted: true, itemId: contentType, contentType});
  const cat = (title, ...kinds) => [...P.purchaseCategory({title, items: kinds.map(item)}, [], 'type')];
  assert.deepEqual(cat('Humble Book Bundle: PDF editions', 'book', 'unknown'), ['Books']);
  assert.deepEqual(cat('Humble Audiobook Bundle: Fiction', 'audiobook'), ['Audiobooks']);
  assert.deepEqual(cat('Humble Bundle: Multiple media', 'book', 'comic', 'audiobook'), ['Mixed media']);
});
test('long individual filenames cannot split a purchase across shortened folders', () => {
  const policy = P.normalizeOrganization({root: 'r'.repeat(60), layout: 'year-type-bundle'});
  const purchase = {...ASTRO, title: 'a'.repeat(100)}, folder = P.bundleFolder(purchase, policy);
  const files = [file(1), file(2, {fileName: 'f'.repeat(145) + '.pdf'})];
  const paths = [...P.purchasePaths({files, purchase, policy, folder}).paths.values()];
  assert.equal(paths.length, 2);
  assert.equal(paths[0].slice(0, paths[0].lastIndexOf('/')), paths[1].slice(0, paths[1].lastIndexOf('/')));
  assert.ok(paths.every(P.validRelativePath));
});
test('distinct purchases with one folder name get stable, distinct identity-derived suffixes', () => {
  const policy = P.normalizeOrganization({preset: 'reference-compatible'}), a = {purchaseId: 'purchase-a', title: 'Humble Book Bundle: Encore', purchasedAt: '2026-01-02'}, b = {...a, purchaseId: 'purchase-b'};
  const name = P.bundleFolder(a, policy);
  assert.equal(name, P.bundleFolder(b, policy), 'same title and date: the same folder name before collision handling');
  const sa = P.withSuffix(name, a.purchaseId, policy.bundleMax), sb = P.withSuffix(name, b.purchaseId, policy.bundleMax);
  assert.notEqual(sa, sb); assert.equal(sa, P.withSuffix(name, a.purchaseId, policy.bundleMax), 'stable');
  assert.match(sa, /^260102_Encore_[0-9a-f]{6}$/u); assert([...sa].length <= policy.bundleMax);
});
