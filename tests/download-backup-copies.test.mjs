import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {load} from './download-fixture.mjs';

// A repair downloaded beside a damaged copy is saved by the browser under a numbered name, which
// history records; a Full check must read both copies (observed in live validation).
const B = load(['download-paths.js', 'download-backup.js']).LibraryDownloadBackup;
const md5 = s => createHash('md5').update(s).digest('hex');
const DIR = 'Library/Comics/Horror Comic Collection';
const file = {fileKey: 'f', fileName: 'Return of the Living Dead 3.pdf', expectedSize: 100, checksums: {md5: md5('good')}, format: 'pdf',
  paths: [{layout: 'default', path: `${DIR}/Return of the Living Dead 3.pdf`}], names: ['Return of the Living Dead 3 (1).pdf']};
const entries = [{path: `downloads/${DIR}/Return of the Living Dead 3.pdf`, size: 100, lastModified: 1}, {path: `downloads/${DIR}/Return of the Living Dead 3 (1).pdf`, size: 100, lastModified: 2}];
const digests = r => new Map(r.candidates.map(c => [c.entry.id, {md5: md5(c.entry.path.includes('(1)') ? 'good' : 'damaged')}]));

test('a full check reads every copy at the expected place: a damaged copy never hides a repaired one', () => {
  const r = B.match(B.buildIndex(entries), [file]).results.get('f');
  assert.equal(r.state, 'located'); assert.equal(r.reason, 'several-copies');
  const read = B.toHash(r);
  assert.equal(read.length, 2, 'both copies are read');
  const all = digests(r), computed = new Map(read.map(c => [c.entry.id, all.get(c.entry.id)]));
  const resolved = B.resolve(r, computed);
  assert.equal(resolved.state, 'located'); assert.equal(resolved.checksum.result, 'match');
  assert.match(resolved.chosen.entry.path, /\(1\)\.pdf$/u);
  // Both copies damaged: the file still differs.
  const bad = B.resolve(r, new Map(read.map(c => [c.entry.id, {md5: md5('damaged')}])));
  assert.equal(bad.state, 'mismatch'); assert.equal(bad.reason, 'checksum-differs');
});

test('negative control: reading only the chosen copy reports the repaired file as different', () => {
  const r = B.match(B.buildIndex(entries), [file]).results.get('f');
  const all = digests(r), chosenOnly = new Map([[r.chosen.entry.id, all.get(r.chosen.entry.id)]]);
  assert.equal(B.resolve(r, chosenOnly).state, 'mismatch');
});

test('a single copy at the expected place reads only that copy', () => {
  const one = B.match(B.buildIndex([entries[0]]), [{...file, names: []}]).results.get('f');
  assert.equal(B.toHash(one).length, 1); assert.equal(B.toHash(one)[0], one.chosen);
});
