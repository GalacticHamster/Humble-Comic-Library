// The independent live-download limits: every limit stops the run when exceeded, from observations
// alone (no extension state). Synthetic events only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {validatePolicy, createGuard, sanitizeUrl} from './live-guard/core.mjs';
import {enforce} from './live-guard/session.mjs';

const DEST = process.platform === 'win32' ? 'C:/validation/downloads' : '/validation/downloads';
const base = {maxStarts: 3, maxDistinctFiles: 2, maxTotalBytes: 10000, maxFileBytes: 6000, maxElapsedMs: 60000, maxConcurrent: 1, maxRetriesPerFile: 1, maxRequestsPerMinute: 5, stallMs: 5000,
  destinations: [DEST], files: [{name: 'a.epub', maxBytes: 5000}, {name: 'b.pdf'}], providerHosts: ['www.humblebundle.com']};
function guard(overrides = {}) {
  let t = 1_000_000; const v = validatePolicy({...base, ...overrides}); assert(v.ok, JSON.stringify(v.errors));
  const g = createGuard(v.policy, {now: () => t});
  return {g, advance: ms => { t += ms; }};
}
const codes = r => r.violations.map(v => v.code);

test('renaming a partial file does not count its bytes a second time', () => {
  const {g} = guard({maxTotalBytes:6000});
  assert.equal(g.diskSnapshot([[DEST+'/a.epub.part',4000]]).stop,false);
  assert.equal(g.diskSnapshot([[DEST+'/a.epub',6000]]).stop,false);
  assert.equal(g.summary().totalBytes,6000);
});

test('an explicit signing allowance permits one POST at the approved path and phase only', () => {
  const url = 'https://www.humblebundle.com/home/library/fixture-id';
  const signing = { phase: 'approved-transfer', url };
  const request = {id: 'one', url, method: 'POST', automated: true, signing: true};
  const {g} = guard({signing});
  g.phase(signing.phase);
  assert.equal(g.providerRequest(request).stop, false);
  assert.deepEqual(codes(g.providerRequest({...request,id:'two'})), ['signing-attempt']);
  for (const [phase, change] of [['metadata', {}], [signing.phase,{automated:false}], [signing.phase,{hop:true}], [signing.phase,{url:url+'/other'}]]) {
    const {g: refused} = guard({signing});
    refused.phase(phase);
    assert.deepEqual(codes(refused.providerRequest({...request,...change})), ['signing-attempt']);
  }
  assert.equal(validatePolicy({...base,signing:{...signing,url:url+'?secret'}}).ok,false);
});

test('the browser guard records delayed Firefox attribution after closing the run', async () => {
  const {g} = guard({blockedHosts:['cdn.humble.com']});
  let polls = 0, actions = 0;
  const session = {browser:'firefox', extensionEval:async()=>[], drainPrivileged:async()=>{
    polls++;
    const net = polls === 1 ? [{kind:'request',id:'blocked',url:'https://cdn.humble.com/file'}] :
      polls === 2 ? [{kind:'request',id:'delayed',url:'https://www.humblebundle.com/home/library',automated:true,script:'download-humble.js'}] : [];
    return {net,restarts:0};
  }};
  const result = await enforce(session,g,{destinations:[],traffic:true,revoke:false,drainAfterStopMs:300,
    onStop:()=>{actions++;},until:({stopped})=>stopped});
  assert.equal(actions,1);
  assert.equal(result.traffic.phases.initial.automated,1);
  assert.deepEqual(codes(result),['blocked-host']);
});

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
test('the initial native path retains its exact filename when checking an approved ZIP alias', () => {
  const {g} = guard({files:[{name:'Book.epub'},{name:'Book.zip'}]});
  assert.equal(g.start({id:1, filename:'Book.zip', path:DEST+'/Book.zip'}).stop, false);
  assert.equal(g.summary().log.some(e=>e.type==='renamed'), false);
  assert.deepEqual(codes(g.destination(1, DEST+'/book.zip')), ['unexpected-file']);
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

// Metadata-only runs: nothing may start, automated provider requests are limited, page traffic is not.
const zero = {...base, maxStarts: 0, maxDistinctFiles: 0, maxTotalBytes: 0, maxFileBytes: 0, maxConcurrent: 0, maxRetriesPerFile: 0, maxRequestsPerMinute: 75, files: [], blockedHosts: ['humble.com'], countUnrelated: true, stopOnRestart: false,
  automated: {budget: 3, minSpacingMs: 900, maxInFlight: 1, maxServerErrors: 2, stopStatuses: [401, 403, 429, 503]}};
const H = 'https://www.humblebundle.com';
test('an empty approved-file list is accepted only when nothing may start', () => {
  assert.equal(validatePolicy(zero).ok, true);
  assert.equal(validatePolicy({...zero, maxStarts: 1}).ok, false);
  assert.equal(validatePolicy({...zero, automated: {...zero.automated, budget: -1}}).ok, false);
  assert.equal(validatePolicy({...zero, countUnrelated: 'yes'}).ok, false);
});
test('in a run that allows no start, any start stops it, including one the extension did not make', () => {
  for (const owned of [true, false]) {
    const {g} = guard(zero);
    const r = g.start({id: 1, url: H + '/x.bin', filename: 'x.bin', path: DEST + '/x.bin', owned});
    assert.equal(r.stop, true, String(owned)); assert(codes(r).includes('starts'));
  }
  // Without countUnrelated, a person's own download is only recorded (download runs).
  const {g} = guard({...zero, countUnrelated: false});
  assert.equal(g.start({id: 2, url: H + '/y.bin', filename: 'y.bin', owned: false}).stop, false);
});
test('a background restart is recorded without a stop when restarts are allowed', () => {
  const {g} = guard(zero); assert.equal(g.restart('background').stop, false);
  assert(g.summary().log.some(e => e.type === 'restart'));
  const {g: h} = guard({...zero, stopOnRestart: true}); assert.deepEqual(codes(h.restart('background')), ['restart']);
});
test('automated requests: spacing, in flight, budget per phase; page traffic and redirect hops are not limited', () => {
  const {g, advance} = guard(zero); g.phase('ownership-sync', 3);
  for (let i = 0; i < 20; i++) g.providerRequest({id: 'p' + i, url: H + '/page?' + i, automated: false, at: 1000 + i});
  let at = 0; const next = (id, extra = {}) => { advance(1000); at += 1000; const r = g.providerRequest({id, url: H + '/home/library', automated: true, script: 'library-entitlements.js', at, ...extra}); g.providerResponse({id, url: H + '/home/library', status: 200, automated: true}); g.providerDone(id); return r; };
  assert.equal(next('a').stop, false); assert.equal(next('b').stop, false); assert.equal(next('c').stop, false);
  // A redirect hop of an earlier request is counted, never spaced.
  assert.equal(g.providerRequest({id: 'c', url: H + '/home/library?_rsc=1', automated: true, script: 'library-entitlements.js', hop: true, at}).stop, true);
  assert.deepEqual(codes(g.tick()), ['automated-budget']);
  const t = g.summary().traffic.phases['ownership-sync'];
  assert.equal(t.automated, 4); assert.equal(t.hops, 1); assert.equal(t.page, 20); assert.equal(t.byScript['library-entitlements.js'], 4);
  // A new phase has its own budget; spacing and in-flight limits stop at once.
  const {g: h} = guard(zero); h.phase('metadata', 10);
  h.providerRequest({id: 1, url: H + '/home/library/a', automated: true, at: 0});
  assert.deepEqual(codes(h.providerRequest({id: 2, url: H + '/home/library/b', automated: true, at: 500})), ['automated-spacing', 'automated-in-flight']);
});
test('statuses, sign-out redirects, server errors, signing requests and download hosts stop the run', () => {
  const run = fn => { const {g} = guard(zero); fn(g); return codes(g.tick()); };
  for (const status of [401, 403, 429, 503]) assert.deepEqual(run(g => g.providerResponse({id: 1, url: H + '/x', status, automated: true})), ['provider-status'], String(status));
  // Page traffic: only a rate limit stops; a page 403 does not.
  assert.deepEqual(run(g => g.providerResponse({id: 1, url: H + '/x', status: 403, automated: false})), []);
  assert.deepEqual(run(g => g.providerResponse({id: 1, url: H + '/x', status: 429, automated: false})), ['provider-status']);
  assert.deepEqual(run(g => g.providerResponse({id: 1, url: H + '/x', status: 302, automated: true, location: '/login?goto=x'})), ['signed-out']);
  assert.deepEqual(run(g => g.providerResponse({id: 1, url: H + '/x', status: 302, automated: true, location: '/home/library?_rsc=1'})), []);
  assert.deepEqual(run(g => { g.providerResponse({id: 1, url: H + '/x', status: 500, automated: true}); g.providerResponse({id: 2, url: H + '/x', status: 502, automated: true}); }), ['server-errors']);
  assert.deepEqual(run(g => g.providerRequest({id: 1, url: H + '/home/library/abc', method: 'POST', signing: true, automated: false})), ['signing-attempt']);
  assert.deepEqual(run(g => g.providerRequest({id: 1, url: 'https://cdn.humble.com/a.epub?sig=secret', automated: false})), ['blocked-host']);
  const {g} = guard(zero); g.providerRequest({id: 1, url: 'https://cdn.humble.com/a.epub?sig=secret'});
  assert(!JSON.stringify(g.summary()).includes('secret'), 'signed query strings are never kept');
});
