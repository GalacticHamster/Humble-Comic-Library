import test from 'node:test';
import assert from 'node:assert/strict';
import {load, copy, file, ACCOUNT, OTHER} from './download-fixture.mjs';

const ctx = load(['download-store.js', 'download-paths.js', 'download-core.js', 'download-discovery.js']);
const S = ctx.LibraryDownloadStore, Dv = ctx.LibraryDownloadDiscovery, L = ctx.LibraryDownloads;
const record = (purchaseId, items) => ({purchaseId, purchaseTitle: 'Bundle ' + purchaseId, items: items.map(([itemId, resolution]) => ({itemId, title: itemId, contentType: 'book', resolution, files: resolution === 'verified' ? 1 : 0, problems: []})),
  files: items.filter(([, r]) => r === 'verified').map(([itemId]) => L.normalizeFile(file(1, {fileKey: `humble:${itemId}:f`, itemId, purchaseId}))), redeemElsewhere: 0, unparsed: 0});
function setup({reply = (a, p) => ({ok: true, record: record(p, [[p + '-i1', 'verified'], [p + '-i2', 'verified']])}), settings = {}, db = S.memory(), active = ACCOUNT} = {}) {
  const clock = {t: Date.parse('2026-12-01T00:00:00Z')}, reads = [], state = {active};
  const discovery = Dv.createDiscovery({db, account: async () => state.active, now: () => clock.t, sleep: async ms => { clock.t += ms; }, settings: {batch: 1000, ...settings},
    read: async (accountId, purchaseId) => { reads.push(purchaseId); return reply(accountId, purchaseId, reads.length); }});
  return {discovery, db, clock, reads, state};
}
const purchases = n => Array.from({length: n}, (_, i) => ({purchaseId: 'p' + String(i).padStart(5, '0'), title: 'Bundle ' + i}));
const files = (db, accountId, purchaseId) => db.tx(['files'], 'readonly', t => t.query('files', {index: 'purchase', prefix: [accountId, purchaseId]}));
const purchase = (db, accountId, purchaseId) => db.tx(['purchases'], 'readonly', t => t.get('purchases', [accountId, purchaseId]));

test('a library is read purchase by purchase, paced, and only new purchases on the next run', async () => {
  const s = setup(); await s.discovery.start(ACCOUNT, purchases(5));
  const t0 = s.clock.t, r = await s.discovery.run();
  assert.equal(r.read, 5); assert.equal(r.reason, 'done'); assert.equal(s.clock.t - t0, 4 * 1500, 'paced between purchases');
  assert.deepEqual(copy(await s.discovery.status(ACCOUNT)).counts, {pending: 0, complete: 5, partial: 0, failed: 0});
  assert.equal((await s.discovery.start(ACCOUNT, purchases(7))).marked, 2, 'incremental: only the two new purchases');
  await s.discovery.run(); assert.equal(s.reads.length, 7);
  // Stale: read again only after the freshness window.
  assert.equal((await s.discovery.start(ACCOUNT, purchases(7), {mode: 'stale'})).marked, 0);
  s.clock.t += 31 * 24 * 3600000; assert.equal((await s.discovery.start(ACCOUNT, purchases(7), {mode: 'stale'})).marked, 7);
});
test('discovery never queues or starts a download', async () => {
  const s = setup(); await s.discovery.start(ACCOUNT, purchases(3)); await s.discovery.run();
  const snap = s.db.snapshot(); assert.equal(snap.queue.length, 0); assert.equal(snap.attempts.length, 0); assert.equal(snap.sessions.length, 0);
});
test('preparing a plan only discovers selected unchecked purchases and leaves existing work alone', async () => {
  const all = purchases(5);
  const s = setup({settings: {maxAttempts: 1}, reply: (a, p) => p === 'p00001' ? {ok: false, code: 'unavailable'} :
    {ok: true, record: record(p, [['item-' + p, 'verified']])}});
  await s.discovery.start(ACCOUNT, all, {purchaseIds: ['p00000', 'p00001']});
  await s.discovery.run();
  assert.equal((await purchase(s.db, ACCOUNT, 'p00001')).status, 'failed');
  await s.discovery.start(ACCOUNT, all, {purchaseIds: ['p00002']});
  assert.equal((await s.discovery.start(ACCOUNT, all, {mode: 'prepare', purchaseIds: ['p00003']})).busy, true);
  assert.equal(await purchase(s.db, ACCOUNT, 'p00003'), undefined);
  await s.discovery.run();
  const result = await s.discovery.start(ACCOUNT, all, {mode: 'prepare', purchaseIds: ['p00000', 'p00001', 'p00003']});
  assert.equal(result.marked, 1);
  await s.discovery.run();
  assert.deepEqual(s.reads, ['p00000', 'p00001', 'p00002', 'p00003']);
  assert.equal((await purchase(s.db, ACCOUNT, 'p00001')).status, 'failed');
  assert.equal(await purchase(s.db, ACCOUNT, 'p00004'), undefined);
  const snap = s.db.snapshot();
  assert.deepEqual([snap.queue.length, snap.sessions.length, snap.attempts.length], [0, 0, 0]);
});
test('a sibling item that fails does not stop the valid items; earlier verified files are never discarded', async () => {
  let round = 0;
  const s = setup({reply: (a, p) => ({ok: true, record: record(p, round === 0 ? [['i1', 'verified'], ['i2', 'verified'], ['i3', 'unresolved']] : [['i1', 'verified'], ['i2', 'unresolved']])})});
  await s.discovery.start(ACCOUNT, [{purchaseId: 'p1'}]); await s.discovery.run();
  let p = await purchase(s.db, ACCOUNT, 'p1'); assert.equal(p.status, 'partial'); assert.equal((await files(s.db, ACCOUNT, 'p1')).length, 2, 'valid items admitted beside the failed one');
  // A later reply that cannot resolve item 2 (and omits item 3): item 2's verified file is kept, marked stale.
  round = 1; await s.discovery.start(ACCOUNT, [{purchaseId: 'p1'}], {mode: 'all'}); await s.discovery.run();
  const list = await files(s.db, ACCOUNT, 'p1');
  assert.deepEqual(copy(list.map(f => [f.itemId, f.staleSince ? 'stale' : 'fresh']).sort()), [['i1', 'fresh'], ['i2', 'stale']]);
  p = await purchase(s.db, ACCOUNT, 'p1'); assert.equal(p.status, 'partial'); assert.equal(p.items.find(i => i.itemId === 'i2').keptFiles, 1);
});
test('provider-wide problems pause discovery and keep purchases pending; per-purchase failures are retried, then reported', async () => {
  let available = false;
  const s = setup({reply: (a, p) => !available ? {ok: false, code: 'provider-unavailable'} : p === 'p00001' ? {ok: false, code: 'transient'} : {ok: true, record: record(p, [['x', 'verified']])}, settings: {backoffMs: [1000, 1000, 1000]}});
  await s.discovery.start(ACCOUNT, purchases(3));
  assert.equal((await s.discovery.run()).reason, 'paused'); assert.equal(s.reads.length, 1);
  assert.equal((await s.discovery.status(ACCOUNT)).counts.pending, 3, 'nothing was marked failed');
  available = true; await s.discovery.unpause(['provider-unavailable']);
  for (let n = 0; n < 5; n++) { await s.discovery.run(); s.clock.t += 2000; }
  assert.deepEqual(copy(await s.discovery.status(ACCOUNT)).counts, {pending: 0, complete: 2, partial: 0, failed: 1});
  assert.equal(s.reads.filter(p => p === 'p00001').length, 3, 'three attempts, then failed');
  assert.equal((await s.discovery.start(ACCOUNT, purchases(3), {mode: 'retry'})).marked, 1, 'retry picks up the failed purchase');
});
test('an interrupted discovery resumes where it stopped after a restart', async () => {
  const db = S.memory(); let stopAt = 4;
  const first = setup({db, reply: (a, p, n) => { if (n === stopAt) throw Error('background stopped'); return {ok: true, record: record(p, [['x', 'verified']])}; }});
  await first.discovery.start(ACCOUNT, purchases(10)); await first.discovery.command('pause', ACCOUNT);
  assert.equal((await first.discovery.run()).reason, 'paused');
  await first.discovery.command('resume', ACCOUNT);
  const r1 = await setup({db, settings: {batch: 3}}).discovery.run(); assert.equal(r1.read, 3);
  // A new background (restart) continues with the remaining purchases, oldest first.
  const second = setup({db}); await second.discovery.run();
  assert.deepEqual(copy(second.reads), purchases(10).slice(3).map(p => p.purchaseId));
  assert.equal((await second.discovery.status(ACCOUNT)).counts.complete, 10);
});
test('cancel returns pending purchases to their previous state', async () => {
  const s = setup(); await s.discovery.start(ACCOUNT, purchases(2)); await s.discovery.run();
  await s.discovery.start(ACCOUNT, purchases(4), {mode: 'all'}); await s.discovery.command('cancel', ACCOUNT);
  assert.deepEqual(copy(await s.discovery.status(ACCOUNT)).counts, {pending: 0, complete: 2, partial: 0, failed: 0});
});
test('discovery is per account: the same purchase identifiers never mix', async () => {
  const s = setup(); await s.discovery.start(ACCOUNT, purchases(2)); await s.discovery.run();
  s.state.active = OTHER; await s.discovery.start(OTHER, purchases(2)); await s.discovery.run();
  assert.equal((await files(s.db, ACCOUNT, 'p00000')).length, 2); assert.equal((await files(s.db, OTHER, 'p00000')).length, 2);
  assert(!(await files(s.db, OTHER, 'p00000')).some(f => f.accountId !== OTHER));
});
test('large library: 2,000 purchases and 16,000 files are discovered in bounded batches', async () => {
  const s = setup({settings: {batch: 500, spacingMs: 0}, reply: (a, p) => ({ok: true, record: {purchaseId: p, purchaseTitle: p, items: [{itemId: p + 'i', title: 'x', contentType: 'book', resolution: 'verified', files: 8, problems: []}],
    files: Array.from({length: 8}, (_, k) => L.normalizeFile(file(k, {fileKey: `humble:${p}:${k}`, itemId: p + 'i', purchaseId: p}))), redeemElsewhere: 0, unparsed: 0}})});
  await s.discovery.start(ACCOUNT, purchases(2000));
  const t0 = performance.now(); let runs = 0;
  while ((await s.discovery.status(ACCOUNT)).counts.pending) { const r = await s.discovery.run(); assert(r.read <= 500); runs++; }
  const ms = performance.now() - t0;
  assert.equal(runs, 4); assert.equal(s.db.snapshot().files.length, 16000);
  console.log(`# 2,000 purchases, 16,000 files discovered in ${runs} batches, ${ms.toFixed(0)} ms (memory store, provider replies synthetic)`);
});
test('discovery and queue work running at the same time on one database lose nothing', async () => {
  const s = setup({settings: {spacingMs: 0}});
  const engine = L.createEngine({db: s.db, downloads: null, provider: {id: 'humble', allowUrl: () => true, acquire: async () => ({ok: false, code: 'transient'})}, account: async () => ACCOUNT});
  await s.discovery.start(ACCOUNT, purchases(40));
  const entries = Array.from({length: 200}, (_, n) => ({file: L.normalizeFile(file(n + 1, {fileKey: `humble:q${n}:f`})), target: `Humble Library/Books/B/q${n}.epub`}));
  await Promise.all([s.discovery.run(), engine.enqueue(entries.slice(0, 100)), engine.enqueue(entries.slice(100))]);
  const ids = (await engine.status({limit: 1000})).items.map(i => i.id);
  await Promise.all([engine.command('pause', ids.slice(0, 50)), s.discovery.start(ACCOUNT, purchases(40), {mode: 'all'}).then(() => s.discovery.run()), engine.command('cancel', ids.slice(50, 80))]);
  const st = await engine.status({states: L.STATES, limit: 1000});
  assert.equal(st.items.length, 200); assert.equal(st.counts.paused, 50); assert.equal(st.counts.cancelled, 30); assert.equal(st.counts.queued, 120);
  assert.deepEqual(copy(await s.discovery.status(ACCOUNT)).counts, {pending: 0, complete: 40, partial: 0, failed: 0});
  assert.equal(s.db.snapshot().files.length, 80);
});

// Terminal item outcomes (no direct download, not accessible) complete a purchase: a retry reads only
// purchases with an outcome a later read could change; a stale refresh still reads everything.
test('purchases whose only gaps are terminal are complete and never retried; unresolved ones are', async () => {
  const outcomes = {p1: [['a', 'verified'], ['b', 'no-direct-download']], p2: [['c', 'verified'], ['d', 'not-accessible']], p3: [['e', 'verified'], ['f', 'unresolved']], p4: [['g', 'verified'], ['h', 'missing-at-provider']]};
  const s = setup({reply: (a, p) => ({ok: true, record: record(p, outcomes[p])})}), list = Object.keys(outcomes).map(purchaseId => ({purchaseId}));
  await s.discovery.start(ACCOUNT, list); await s.discovery.run();
  assert.deepEqual(Object.fromEntries(await Promise.all(list.map(async x => [x.purchaseId, (await purchase(s.db, ACCOUNT, x.purchaseId)).status]))), {p1: 'complete', p2: 'complete', p3: 'partial', p4: 'partial'});
  assert.equal((await s.discovery.start(ACCOUNT, list, {mode: 'retry'})).marked, 2, 'only the purchases a read could change');
  await s.discovery.run(); assert.deepEqual(s.reads.slice(4).sort(), ['p3', 'p4']);
  s.clock.t += 31 * 24 * 3600000; assert.equal((await s.discovery.start(ACCOUNT, list, {mode: 'stale'})).marked, 4, 'a stale refresh still reads every purchase');
});
test('saved records from before terminal outcomes were told apart are normalized without a provider request', async () => {
  const s = setup();
  await s.db.tx(['purchases'], 'readwrite', async t => {
    await t.put('purchases', {accountId: ACCOUNT, purchaseId: 'old-1', status: 'partial', order: 1, observedAt: '2026-11-01T00:00:00.000Z', items: [{itemId: 'a', resolution: 'verified'}, {itemId: 'b', resolution: 'no-direct-download'}], redeemElsewhere: 1, unparsed: 0});
    await t.put('purchases', {accountId: ACCOUNT, purchaseId: 'old-2', status: 'partial', order: 2, observedAt: '2026-11-01T00:00:00.000Z', items: [{itemId: 'c', resolution: 'verified'}, {itemId: 'd', resolution: 'unresolved'}], redeemElsewhere: 0, unparsed: 0});
  });
  assert.equal((await s.discovery.normalize(ACCOUNT)).changed, 1);
  assert.equal((await purchase(s.db, ACCOUNT, 'old-1')).status, 'complete'); assert.equal((await purchase(s.db, ACCOUNT, 'old-2')).status, 'partial');
  assert.equal((await s.discovery.normalize(ACCOUNT)).changed, 0, 'idempotent'); assert.equal(s.reads.length, 0);
});
