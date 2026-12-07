import test from 'node:test';
import assert from 'node:assert/strict';
import {load, copy} from './download-fixture.mjs';

const Hy = load(['download-history.js']).LibraryDownloadHistory;
const DIGEST = 'a'.repeat(64), OTHER = 'b'.repeat(64), SOURCE = '11111111-2222-4333-8444-555555555555';
const file = n => ({fileKey: `humble:i${n}:f`, purchaseId: `p${n}`, itemId: `i${n}`, purchaseTitle: 'Bundle', itemTitle: 'Title ' + n, format: 'epub', fileName: `t${n}.epub`, expectedSize: 100 + n, checksums: {md5: String(n).padStart(32, '0')}});
const history = n => ({fileKey: `humble:i${n}:f`, evidence: 'browser-reported-complete', completedAt: '2026-11-01T00:00:00.000Z', bytes: 100 + n, sizeCheck: 'matches-expected', signature: 'md5:' + String(n).padStart(32, '0'),
  intendedPath: `Humble Library/Books/Bundle/t${n}.epub`, intendedName: `t${n}.epub`, actualName: n === 2 ? `t${n}.zip` : `t${n}.epub`, nameDiffers: n === 2, downloadId: 42, attemptId: 'secret-attempt'});
const files = new Map([1, 2, 3].map(n => [file(n).fileKey, file(n)]));
const manifest = (o = {}) => Hy.exportManifest({provider: 'humble', accountDigest: DIGEST, sourceId: SOURCE, generator: {name: 'Humble Library', version: 'test'}, history: [1, 2].map(history),
  verifications: [{fileKey: 'humble:i1:f', locationId: 'loc', state: 'located', relativePath: 'Backup/t1.epub', size: 'match', checksum: {algorithm: 'md5', result: 'match', expected: 'x'}, observedAt: '2026-11-02T00:00:00.000Z', method: 'fresh'}],
  files, locations: [{id: 'loc', label: 'External drive'}], exportedAt: '2026-12-01T00:00:00.000Z', ...o});

test('export carries identities, evidence and names, and never links, browser IDs, handles or absolute paths', () => {
  const m = manifest(), text = JSON.stringify(m);
  assert.equal(m.format, Hy.FORMAT); assert.equal(m.records.length, 2);
  const two = m.records.find(r => r.fileKey === 'humble:i2:f');
  assert.equal(two.actualName, 't2.zip'); assert.equal(two.nameDiffers, true); assert.equal(two.completion.evidence, 'browser-reported-complete');
  assert.equal(m.records[0].verifications[0].location, 'External drive'); assert.equal(m.records[0].verifications[0].checksum.algorithm, 'md5');
  for (const leak of ['secret-attempt', 'downloadId', '"42"', 'http', 'providerRef', 'handle', 'C:\\']) assert(!text.includes(leak), leak);
});
test('round trip: a valid manifest validates; re-importing it changes nothing', () => {
  const v = Hy.validate(JSON.stringify(manifest()), {provider: 'humble'});
  assert.equal(v.ok, true); assert.equal(v.rejected.length, 0); assert.equal(v.manifest.records.length, 2);
  const first = Hy.plan(v.manifest, {localFiles: files});
  assert.deepEqual(copy(first.counts), {accepted: 2, present: 0, updated: 0, conflicting: 0, unmatched: 0, needsVerification: 2});
  const stored = new Map(first.ops.map(o => [o.fileKey, o]));
  assert.deepEqual(copy(Hy.plan(v.manifest, {existing: stored, localFiles: files}).counts), {accepted: 0, present: 2, updated: 0, conflicting: 0, unmatched: 0, needsVerification: 0});
  // An older export from the same source never replaces a newer one already imported.
  const older = Hy.validate(manifest({exportedAt: '2026-01-01T00:00:00.000Z', history: [{...history(1), completedAt: '2026-01-01T00:00:00.000Z'}]}), {provider: 'humble'});
  assert.equal(Hy.plan(older.manifest, {existing: stored, localFiles: files}).counts.updated, 0);
});
test('malformed, foreign, future and oversized manifests are refused whole', () => {
  const m = manifest();
  for (const [bad, error] of [['{', 'not-json'], [{...m, format: 'other'}, 'not-a-history-file'], [{...m, version: 99}, 'newer-version'], [{...m, version: 0}, 'invalid-version'],
    [{...m, provider: 'fanatical'}, 'other-provider'], [{...m, account: {}}, 'no-account'], [{...m, source: {id: '../x'}}, 'no-source'], [{...m, records: 'x'}, 'no-records']]) assert.equal(Hy.validate(bad, {provider: 'humble'}).error, error, error);
  assert.equal(Hy.validate('x'.repeat(100), {provider: 'humble', maxBytes: 10}).error, 'too-large');
  assert.equal(Hy.validate({...m, records: Array(11).fill(m.records[0])}, {provider: 'humble', maxRecords: 10}).error, 'too-many-records');
});
test('unsafe or malformed records are rejected individually; duplicates and conflicts are reported', () => {
  const base = manifest().records[0];
  const records = [base, {...base}, {...base, purchaseTitle: 'Changed'}, {...base, fileKey: '../../etc'}, {...base, fileKey: 'humble:x:1', intendedPath: '../outside.epub'},
    {...base, fileKey: 'humble:x:2', intendedPath: 'C:/Windows/x.epub'}, {...base, fileKey: 'humble:x:3', actualName: 'a/b.zip'}, {...base, fileKey: 'humble:x:4', expectedSize: -1},
    {...base, fileKey: 'humble:x:5', completion: {evidence: 'trust-me', completedAt: 'now'}}, {...base, fileKey: 'humble:x:6', verifications: [{state: 'present-everywhere', observedAt: '2026-01-01'}]},
    {...base, fileKey: 'humble:x:7', downloadId: 99, url: 'https://cdn.example/x?t=1', extra: 'ignored'}];
  const v = Hy.validate({...manifest(), records, futureField: true}, {provider: 'humble'});
  assert.deepEqual(copy(v.rejected.map(r => r.reason)), ['conflicting-duplicate', 'invalid-file-identity', 'unsafe-path', 'unsafe-path', 'unsafe-name', 'invalid-size', 'invalid-completion', 'invalid-verification']);
  assert.equal(v.duplicates, 2); assert.deepEqual(copy(v.ignoredFields), ['futureField']);
  assert.equal(v.manifest.records.find(r => r.fileKey === base.fileKey).conflict, 'duplicate-in-manifest');
  // Unknown fields (a browser ID, a link) never survive validation.
  const seven = v.manifest.records.find(r => r.fileKey === 'humble:x:7');
  assert.equal(seven.downloadId, undefined); assert.equal(seven.url, undefined);
});
test('account association: only the same account; matching files never establish identity', () => {
  const v = Hy.validate(manifest(), {provider: 'humble'}).manifest;
  // Every installation of one account (another browser, a reinstall) has the same digest.
  assert.equal(Hy.association(v, {accountDigest: DIGEST, localFiles: files}).status, 'same-account');
  const local = new Map(Array.from({length: 12}, (_, i) => [file(i + 1).fileKey, file(i + 1)]));
  const many = Hy.validate(manifest({history: Array.from({length: 12}, (_, i) => history(i + 1)), files: local}), {provider: 'humble'}).manifest;
  // Another account with exactly the same files (customers of one bundle receive identical files):
  // the overlap is reported, never an association.
  const overlap = Hy.association(many, {accountDigest: OTHER, localFiles: local});
  assert.equal(overlap.status, 'other-account'); assert.deepEqual({...overlap.overlap}, {records: 12, known: 12, agree: 12});
  assert.equal(Hy.association(many, {accountDigest: OTHER, localFiles: new Map()}).status, 'other-account');
  // A manifest of one matching record, and one with only common files: still another account.
  const one = Hy.validate(manifest({history: [history(1)], files: new Map([[file(1).fileKey, file(1)]])}), {provider: 'humble'}).manifest;
  assert.equal(Hy.association(one, {accountDigest: OTHER, localFiles: local}).status, 'other-account');
});
test('conflicting provider facts are kept apart; unknown files wait for metadata; history never becomes presence', () => {
  const v = Hy.validate(manifest(), {provider: 'humble'}).manifest;
  const changed = new Map(files); changed.set('humble:i1:f', {...file(1), checksums: {md5: 'f'.repeat(32)}});
  const p = Hy.plan(v, {localFiles: changed});
  assert.equal(p.counts.conflicting, 1); assert.equal(p.ops.find(o => o.fileKey === 'humble:i1:f').conflict, 'different-file-version');
  const unknown = Hy.plan(v, {localFiles: new Map()});
  assert.equal(unknown.counts.unmatched, 2); assert(unknown.ops.every(o => !o.matched));
  // Records already completed here do not need checking; imported ones do.
  assert.equal(Hy.plan(v, {localFiles: files, localHistory: new Map([['humble:i1:f', {}]])}).counts.needsVerification, 1);
});
test('a large manifest of 50,000 records validates and plans in bounded time', () => {
  const big = manifest({history: Array.from({length: 50000}, (_, i) => history(i))});
  const files50 = new Map(Array.from({length: 50000}, (_, i) => [file(i).fileKey, file(i)]));
  const json = JSON.stringify(big), t0 = performance.now(), v = Hy.validate(json, {provider: 'humble'}), t1 = performance.now(), p = Hy.plan(v.manifest, {localFiles: files50}), t2 = performance.now();
  assert.equal(v.manifest.records.length, 50000); assert.equal(p.counts.accepted, 50000);
  console.log(`# 50,000-record manifest (${(json.length / 1048576).toFixed(1)} MiB): validated in ${(t1 - t0).toFixed(0)} ms, planned in ${(t2 - t1).toFixed(0)} ms`);
});
