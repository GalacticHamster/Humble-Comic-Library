// What a check of a folder may conclude about files it did not find: "missing" only when the listing
// completed and the folder's place in the library is established by enough files; otherwise unknown.
// Also how strongly a found file is identified. Synthetic paths only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {load, copy} from './download-fixture.mjs';

const B = load(['download-paths.js', 'download-backup.js']).LibraryDownloadBackup;
const CATEGORIES = ['Comics', 'Books'];
// A library of 3 categories x 4 bundles x 3 files under the reference layout.
const library = [];
for (const category of CATEGORIES) for (let b = 1; b <= 4; b++) for (let n = 1; n <= 3; n++) {
  const bundle = `26010${b}_${category}Bundle${b}`, name = `${category} ${b}-${n}.pdf`;
  library.push({fileKey: `${category}:${b}:${n}`, fileName: name, expectedSize: 1000 * b + n, checksums: {md5: null}, format: 'pdf', paths: [{layout: 'reference', path: `Humble Library/Books/${category}/${bundle}/${name}`}], names: [], category, bundle, b, n});
}
const at = (f, prefix = 'Backup/Books') => ({path: `${prefix}/${f.category}/${f.bundle}/${f.fileName}`, size: f.expectedSize, lastModified: 1});
const run = (entries, {complete = true, files = library} = {}) => B.match(B.buildIndex(entries), files, {complete});
const count = (r, state) => [...r.results.values()].filter(x => x.state === state).length;
const stateOf = (r, f) => r.results.get(f.fileKey).state;

test('an entire backup root: absent files of every category are missing', () => {
  const present = library.filter(f => f.n !== 3), r = run(present.map(f => at(f)));
  assert.equal(r.scope.prefix, ''); assert.equal(count(r, 'located'), present.length); assert.equal(count(r, 'missing'), library.length - present.length);
});
test('one category: absent files of that category are missing, other categories unknown', () => {
  const comics = library.filter(f => f.category === 'Comics'), r = run(comics.filter(f => f.b !== 4).map(f => ({...at(f), path: at(f).path.replace('Backup/Books/', '')})));
  assert.equal(r.scope.prefix, 'books/comics');
  for (const f of library) assert.equal(stateOf(r, f), f.category !== 'Comics' ? 'unknown' : f.b === 4 ? 'missing' : 'located', f.fileName);
});
test('one bundle, and a subset of one bundle', () => {
  const bundle = library.filter(f => f.category === 'Books' && f.b === 2), only = bundle.slice(0, 2);
  const r = run(only.map(f => ({...at(f), path: `${f.bundle}/${f.fileName}`})));
  for (const f of library) assert.equal(stateOf(r, f), only.includes(f) ? 'located' : bundle.includes(f) ? 'missing' : 'unknown', f.fileName);
});
test('a folder holding a subset of a category (some bundles elsewhere): only that category can be missing', () => {
  const two = library.filter(f => f.category === 'Books' && f.b <= 2), r = run(two.map(f => ({...at(f), path: `Books/${f.bundle}/${f.fileName}`})));
  assert(library.filter(f => f.category !== 'Books').every(f => stateOf(r, f) === 'unknown'));
  assert.equal(r.coverage.expected, 12); assert.equal(r.coverage.found, 6);
});
test('one stray file at its expected place never makes the rest of a large library missing', () => {
  const r = run([at(library[0], 'Downloads/Humble Library/Books')]);
  assert.equal(r.scope, null); assert.equal(stateOf(r, library[0]), 'located'); assert.equal(count(r, 'missing'), 0);
  // Three files agree: the whole library is the scope.
  const three = run(library.slice(0, 3).map(f => at(f, 'Downloads/Humble Library/Books')));
  assert.equal(three.scope.prefix, ''); assert.equal(count(three, 'missing'), library.length - 3);
});
test('renamed folders, unrelated files, a misleading name and several conventions', () => {
  // A renamed category folder: its files are found by name and bundle; the scope comes from the rest.
  const renamed = run(library.map(f => ({...at(f), path: at(f).path.replace('/Comics/', '/My comics/')})));
  assert.equal(count(renamed, 'located'), library.length);
  // Unrelated files change nothing.
  const noise = run([...library.slice(0, 6).map(f => at(f)), ...Array.from({length: 50}, (_, i) => ({path: `Backup/Photos/IMG_${i}.jpg`, size: 1000 + i, lastModified: 1}))]);
  assert.equal(count(noise, 'located'), 6); assert.equal(noise.scope.prefix, '');
  // A selected folder named like a bundle but holding another bundle's files: placed by its contents.
  const misleading = run(library.filter(f => f.category === 'Books' && f.b === 3).map(f => ({path: `${library[0].bundle}/${f.fileName}`, size: f.expectedSize, lastModified: 1})));
  assert(library.filter(f => f.category === 'Comics').every(f => stateOf(misleading, f) !== 'missing'), 'no Comics file is missing because of the folder name');
  // Two conventions mixed (neither reaches 90% of aligned files): no scope, nothing missing.
  const half = library.filter(f => f.category === 'Books'), mixed = run([...half.slice(0, 6).map(f => at(f)), ...half.slice(6).map(f => ({path: `${f.bundle}/${f.fileName}`, size: f.expectedSize, lastModified: 1}))]);
  assert.equal(mixed.scope, null); assert.equal(count(mixed, 'missing'), 0);
});
test('empty, incomplete and cancelled listings conclude nothing is missing', () => {
  assert.equal(count(run([]), 'missing'), 0);
  assert.equal(run([]).scope, null);
  const partial = run(library.slice(0, 20).map(f => at(f)), {complete: false});
  assert.equal(count(partial, 'missing'), 0);
  assert([...partial.results.values()].filter(x => x.state === 'unknown').every(x => x.reason === 'listing-incomplete'));
});
test('many valid files and a few ambiguous ones: the ambiguous stay ambiguous, never located or missing', () => {
  const dup = {...library[1], fileKey: 'twin', paths: [{layout: 'reference', path: `Humble Library/Books/Books/260109_Twin/${library[1].fileName}`}]};
  const r = run([...library.map(f => at(f)).filter(e => !e.path.endsWith(library[1].fileName)), {path: `Loose/${library[1].fileName}`, size: library[1].expectedSize, lastModified: 1}], {files: [...library, dup]});
  assert.equal(stateOf(r, library[1]), 'ambiguous'); assert.equal(r.results.get('twin').state, 'ambiguous');
});
test('identification strength: expected path, unknown size, name and size elsewhere, other format', () => {
  const f = {...library[0], checksums: {md5: 'a'.repeat(32)}}, g = {...library[1], expectedSize: null};
  const r = run([at(f), {...at(g), size: 4321}, {path: 'Elsewhere/' + library[2].fileName, size: library[2].expectedSize, lastModified: 1}, {path: at(library[3]).path.replace('.pdf', '.epub'), size: 5, lastModified: 1}],
    {files: [f, g, library[2], library[3]]});
  // An exact path with a matching size is located; it is not a checksum verification.
  assert.equal(stateOf(r, f), 'located'); assert.equal(r.results.get(f.fileKey).checksum, undefined);
  // An exact path with an unknown provider size is located at its expected place, size unknown.
  assert.equal(stateOf(r, g), 'located'); assert.equal(r.results.get(g.fileKey).chosen.size, 'unknown');
  assert.equal(stateOf(r, library[2]), 'probable');
  // Another format with the same stem and another size is another file: never a differing copy.
  assert.notEqual(stateOf(r, library[3]), 'mismatch');
});

// ---------------------------------------------------------------- negative controls
function altered(file, from, to) {
  const source = fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  assert.equal(source.split(from).length, 2, 'the removed safeguard exists once: ' + from.slice(0, 60));
  return load(['download-paths.js'], {}, {[file]: source.replace(from, () => to)}).LibraryDownloadBackup;
}
test('negative control: without the minimum support, one stray file would make the library missing', () => {
  const broken = altered('download-backup.js', 'votes[0][1] >= Math.min(3, Math.max(1, Math.ceil(files.filter(under(top)).length / 10))) ? top : null', 'true ? top : null');
  const r = broken.match(broken.buildIndex([at(library[0], 'Downloads/Humble Library/Books')]), library);
  assert.equal([...r.results.values()].filter(x => x.state === 'missing').length, library.length - 1);
});
test('negative control: without the selection check, a result from another folder selection would be reused', () => {
  const prev = {relativePath: 'r/a.pdf', localSize: 10, localModified: 1, selectionKey: 'drive-A', checksum: {algorithm: 'md5', result: 'match', expected: 'aa'}};
  const entry = {path: 'r/a.pdf', size: 10, lastModified: 1}, file = {checksums: {md5: 'aa'}};
  assert.equal(B.reusable(prev, entry, file, {selectionKey: 'drive-B'}), false);
  const broken = altered('download-backup.js', '    if (previous.selectionKey !== selectionKey) return false;\n'.replace('\n', fs.readFileSync(new URL('../download-backup.js', import.meta.url), 'utf8').includes('\r\n') ? '\r\n' : '\n'), '');
  assert.equal(broken.reusable(prev, entry, file, {selectionKey: 'drive-B'}), true);
});
test('negative control: with a modification-time tolerance, a file changed a second later would reuse its old result', () => {
  const prev = {relativePath: 'r/a.pdf', localSize: 10, localModified: 1700000000000, selectionKey: 'k', checksum: {algorithm: 'md5', result: 'match', expected: 'aa'}};
  const changed = {path: 'r/a.pdf', size: 10, lastModified: 1700000001000};
  assert.equal(B.reusable(prev, changed, {checksums: {md5: 'aa'}}, {selectionKey: 'k'}), false);
  const broken = altered('download-backup.js', 'previous.localModified !== entry.lastModified', 'Math.abs(previous.localModified - entry.lastModified) > 2000');
  assert.equal(broken.reusable(prev, changed, {checksums: {md5: 'aa'}}, {selectionKey: 'k'}), true);
});
