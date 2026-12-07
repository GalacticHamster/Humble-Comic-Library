// The independent live-download limits: every limit stops the run when exceeded, from observations
// alone (no extension state). Synthetic events only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {validatePolicy, createGuard, sanitizeUrl} from './live-guard/core.mjs';

const DEST = process.platform === 'win32' ? 'C:/validation/downloads' : '/validation/downloads';
const base = {maxStarts: 3, maxDistinctFiles: 2, maxTotalBytes: 10000, maxFileBytes: 6000, maxElapsedMs: 60000, maxConcurrent: 1, maxRetriesPerFile: 1, maxRequestsPerMinute: 5, stallMs: 5000,
  destinations: [DEST], files: [{name: 'a.epub', maxBytes: 5000}, {name: 'b.pdf'}], providerHosts: ['www.humblebundle.com']};
function guard(overrides = {}) {
  let t = 1_000_000; const v = validatePolicy({...base, ...overrides}); assert(v.ok, JSON.stringify(v.errors));
  const g = createGuard(v.policy, {now: () => t});
  return {g, advance: ms => { t += ms; }};
}
const codes = r => r.violations.map(v => v.code);

test('a policy without every limit, destination and approved file is refused', () => {
  for (const drop of ['maxStarts', 'maxTotalBytes', 'stallMs', 'destinations', 'files', 'providerHosts']) { const p = {...base}; delete p[drop]; assert.equal(validatePolicy(p).ok, false, drop); }
  assert.equal(validatePolicy({...base, destinations: ['relative/dir']}).ok, false);
  assert.equal(validatePolicy({...base, files: [{name: '../x.epub'}]}).ok, false);
  assert.equal(validatePolicy({...base, maxStarts: -1}).ok, false);
});
test('an approved transfer within every limit does not stop the run', () => {
  const {g, advance} = guard();
  assert.equal(g.start({id: 1, url: 'https://dl.example/a.epub?t=secret', filename: 'a.epub', path: DEST + '/x/a.epub'}).stop, false);
  advance(1000); g.progress({id: 1, bytes: 2000, totalBytes: 4000});
  advance(1000); assert.equal(g.progress({id: 1, bytes: 4000, state: 'complete'}).stop, false);
  const s = g.summary();
  assert.equal(s.starts, 1); assert.equal(s.totalBytes, 4000);
  assert(!JSON.stringify(s).includes('secret'), 'signed query strings are never kept');
});
test('repeated starts of one file count as retries and against the start budget', () => {
  const {g} = guard();
  g.start({id: 1, filename: 'a.epub'}); g.progress({id: 1, bytes: 1, state: 'interrupted'});
  assert.equal(g.start({id: 2, filename: 'a.epub'}).stop, false, 'one retry is allowed');
  g.progress({id: 2, bytes: 1, state: 'interrupted'});
  const r = g.start({id: 3, filename: 'a.epub'});
  assert(r.stop); assert(codes(r).includes('retries'));
  assert(codes(g.start({id: 4, filename: 'b.pdf'})).includes('starts'), 'the fourth start exceeds the budget');
});
test('an unexpected file, a browser-renamed duplicate and a misnamed save stop the run', () => {
  assert(codes(guard().g.start({id: 1, filename: 'c.epub'})).includes('unexpected-file'));
  assert(codes(guard().g.start({id: 1, filename: 'a (1).epub'})).includes('unexpected-file'));
  const {g} = guard(); g.start({id: 1, filename: 'a.epub'});
  assert(codes(g.destination(1, DEST + '/a.zip')).includes('unexpected-file'), 'saved under another name');
});
test('distinct files, concurrency and destinations', () => {
  const one = guard({maxDistinctFiles: 1, maxConcurrent: 5});
  one.g.start({id: 1, filename: 'a.epub'}); assert(codes(one.g.start({id: 2, filename: 'b.pdf'})).includes('distinct-files'));
  const two = guard(); two.g.start({id: 1, filename: 'a.epub'}); assert(codes(two.g.start({id: 2, filename: 'b.pdf'})).includes('concurrent'));
  assert(codes(guard().g.start({id: 1, filename: 'a.epub', path: (process.platform === 'win32' ? 'C:/Users/x/Downloads' : '/home/x/Downloads') + '/a.epub'})).includes('destination'));
  assert.equal(guard().g.start({id: 1, filename: 'a.epub', path: DEST.toUpperCase() + '/Humble Library/a.epub'}).violations.some(v => v.code === 'destination'), process.platform !== 'win32');
});
test('bytes: per file (browser-reported, announced, on disk) and in total', () => {
  let x = guard(); x.g.start({id: 1, filename: 'a.epub'});
  assert(codes(x.g.progress({id: 1, bytes: 5001})).includes('file-bytes'), 'the file\'s own limit');
  x = guard(); x.g.start({id: 1, filename: 'b.pdf'});
  assert(codes(x.g.progress({id: 1, bytes: 10, totalBytes: 999999})).includes('file-bytes-announced'), 'a response announcing more than allowed');
  x = guard(); x.g.start({id: 1, filename: 'b.pdf'}); x.g.progress({id: 1, bytes: 10});
  assert(codes(x.g.disk(DEST + '/b.pdf.crdownload', 7000)).includes('disk-file-bytes'), 'the file system shows more than the browser reported');
  x = guard({maxConcurrent: 2}); x.g.start({id: 1, filename: 'a.epub'}); x.g.start({id: 2, filename: 'b.pdf'}); x.g.progress({id: 1, bytes: 5000});
  assert(codes(x.g.progress({id: 2, bytes: 5500})).includes('total-bytes'));
});
test('a stalled transfer, the elapsed time and the provider request rate', () => {
  let x = guard(); x.g.start({id: 1, filename: 'a.epub'}); x.g.progress({id: 1, bytes: 10}); x.advance(5001);
  assert(codes(x.g.tick()).includes('stalled'));
  x = guard(); x.g.start({id: 1, filename: 'a.epub'}); x.g.progress({id: 1, bytes: 10, state: 'complete'}); x.advance(60001);
  assert(codes(x.g.tick()).includes('elapsed'));
  x = guard();
  for (let i = 0; i < 5; i++) assert.equal(x.g.request('https://www.humblebundle.com/api/v1/order?x=' + i).stop, false);
  x.g.request('https://cdn.example/other');
  assert(codes(x.g.request('https://www.humblebundle.com/home/library')).includes('request-rate'));
  x = guard(); for (let i = 0; i < 5; i++) x.g.request('https://www.humblebundle.com/'); x.advance(60001);
  assert.equal(x.g.request('https://www.humblebundle.com/').stop, false, 'the window moves');
});
test('a restart of the extension during the run stops it; a stop is final', () => {
  const {g} = guard(); g.start({id: 1, filename: 'a.epub'});
  assert(codes(g.restart('background')).includes('restart'));
  g.progress({id: 1, bytes: 1, state: 'complete'});
  assert.equal(g.tick().stop, true);
});
test('URLs are kept without their query string or fragment', () => {
  assert.equal(sanitizeUrl('https://dl.humble.com/abc/file.epub?gamekey=x&ttl=1&t=sig#f'), 'https://dl.humble.com/abc/file.epub');
  assert.equal(sanitizeUrl('not a url'), null);
});
