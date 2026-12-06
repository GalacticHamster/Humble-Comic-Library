import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {load, memoryArea, fakeDownloads, file, copy, settle, ACCOUNT, OTHER} from './download-fixture.mjs';

const L = load(['download-core.js']).LibraryDownloads;
const entry = f => ({file: f, target: `Humble Library/Books/Synthetic Book Bundle/${f.fileName}`});

function setup({results = [], settings = {}, area = memoryArea(), api = fakeDownloads(), account = ACCOUNT} = {}) {
  const clock = {t: Date.parse('2026-12-01T00:00:00Z')}, acquired = [];
  let active = account;
  const provider = {id: 'humble', allowUrl: u => u.hostname === 'dl.example',
    async acquire(item) { acquired.push(copy(item)); const r = typeof results === 'function' ? await results(item) : results.shift(); return r ?? {ok: true, url: `https://dl.example/SIGNED-${item.file.itemId}?token=SYNTHETIC_SECRET`}; }};
  const make = (downloads = api) => L.createEngine({area, downloads, provider, account: async () => active, now: () => clock.t, settings});
  return {engine: make(), make, area, api, clock, acquired, setAccount: a => { active = a; }};
}
const states = async engine => Object.fromEntries((await engine.status()).items.map(i => [i.fileKey.split(':')[1], i.state]));
const noSecrets = area => { const text = JSON.stringify(area.data); assert(!text.includes('SYNTHETIC_SECRET') && !text.includes('dl.example'), 'signed links must not be stored'); assert(!text.includes('C:\\\\Users'), 'browser paths must not be stored'); };

// ------------------------------------------------------------ paths
test('path segments are safe on Windows, macOS and Linux and in both browsers', () => {
  for (const [raw, expected] of [['CON', '_CON'], ['nul.txt', '_nul.txt'], ['LPT1', '_LPT1'], ['a/b\\c', 'a_b_c'], ['..', 'Untitled'], ['  .hidden. ', 'hidden'], ['what?*<>|"', 'what______'],
    ['tab\there', 'tab here'], ['bidi\u202eexe.pdf', 'bidi exe.pdf'], ['Cafe\u0301', 'Caf\u00e9'], ['', 'Untitled'], ['C:', 'C_'], ['trailing...', 'trailing']]) assert.equal(L.segment(raw), expected, raw);
  assert.equal([...L.segment('x'.repeat(500))].length, L.LIMITS.segment);
  assert.equal(L.fileName('dir/../evil.pdf'), 'evil.pdf');
  assert.equal(L.fileName('..\\..\\Windows\\system32.dll'), 'system32.dll');
  assert.equal(L.fileName('shortcut.lnk'), 'shortcut_lnk');
  assert.equal(L.fileName('CON.epub'), '_CON.epub');
  const long = L.fileName('a'.repeat(400) + '.epub'); assert(long.endsWith('.epub') && [...long].length <= L.LIMITS.file);
  assert.equal(L.fileName('\u65e5\u672c\u8a9e\u306e\u672c.epub'), '\u65e5\u672c\u8a9e\u306e\u672c.epub');
  for (const bad of [['..', 'x'], ['/abs'], ['C:', 'x'], ['a', ''], ['a', ' b'], ['.git', 'x'], []]) assert.throws(() => L.joinPath(bad), /Invalid download path/u, JSON.stringify(bad));
  assert.throws(() => L.joinPath(Array(8).fill('x'.repeat(40))), /too long/u);
  for (const bad of ['../x.pdf', '/x.pdf', 'C:/x.pdf', 'a//b.pdf', 'a\\b.pdf']) assert.equal(L.validRelativePath(bad), false, bad);
});

test('file model validates identities and keeps provider references opaque', () => {
  const f = L.normalizeFile(file(1, {checksums: {md5: 'ABCDEF0123456789ABCDEF0123456789', sha1: 'not-a-hash'}}));
  assert.equal(f.checksums.md5, 'abcdef0123456789abcdef0123456789'); assert.equal(f.checksums.sha1, undefined);
  for (const bad of [{fileKey: '../x'}, {accountId: ''}, {provider: 'Bad Provider'}, {observedAt: 'yesterday'}, {providerRef: null}, {providerRef: {x: 'y'.repeat(3000)}}]) assert.throws(() => L.normalizeFile(file(1, bad)));
  assert.equal(L.normalizeFile(file(1, {contentType: 'hologram'})).contentType, 'unknown');
  assert.equal(L.signature(L.normalizeFile(file(1, {checksums: {}, expectedSize: null}))), null);
});

// ------------------------------------------------------------ planning
const files = list => list.map(([n, o]) => L.normalizeFile(file(n, o)));
const chosen = p => copy(p.entries.filter(e => e.include).map(e => e.file.fileName).sort());
test('preferred formats follow content-type policy without collapsing distinct files', () => {
  const book = files([[1, {format: 'pdf', fileName: 'a.pdf'}], [2, {itemId: 'item-1', format: 'epub', fileName: 'a.epub'}], [3, {itemId: 'item-1', format: 'mobi', fileName: 'a.mobi'}]]);
  assert.deepEqual(chosen(L.plan({files: book})), ['a.epub']);
  const comic = files([[1, {contentType: 'comic', format: 'pdf', fileName: 'c.pdf'}], [2, {itemId: 'item-1', contentType: 'comic', format: 'cbr', fileName: 'c.cbr'}], [3, {itemId: 'item-1', contentType: 'comic', format: 'cbz', fileName: 'c.cbz'}]]);
  assert.deepEqual(chosen(L.plan({files: comic})), ['c.cbz']);
  // Multi-volume and same-extension variants: every distinct file of the chosen format is kept.
  const volumes = files([[1, {contentType: 'comic', format: 'cbz', fileName: 'vol1.cbz', expectedSize: 10}], [2, {itemId: 'item-1', contentType: 'comic', format: 'cbz', label: 'CBZ (HD)', fileName: 'vol1_hd.cbz', expectedSize: 900}], [3, {itemId: 'item-1', contentType: 'comic', format: 'pdf', fileName: 'vol1.pdf'}]]);
  const v = L.plan({files: volumes});
  assert.deepEqual(chosen(v), ['vol1.cbz', 'vol1_hd.cbz']); assert.equal(v.notes[0].note, 'multiple-files-same-format');
  const audio = files([1, 2, 3].map(n => [n, {itemId: 'item-1', contentType: 'audiobook', format: 'mp3', fileName: `part${n}.zip`}]).concat([[4, {itemId: 'item-1', contentType: 'audiobook', format: 'flac', fileName: 'all.flac'}]]));
  assert.deepEqual(chosen(L.plan({files: audio})), ['part1.zip', 'part2.zip', 'part3.zip']);
  const all = L.plan({files: book, policy: {mode: 'all'}}); assert.deepEqual(chosen(all), ['a.epub', 'a.mobi', 'a.pdf']);
  const keepBoth = L.plan({files: book, policy: {keepAllPreferred: ['book']}}); assert.deepEqual(chosen(keepBoth), ['a.epub', 'a.pdf']);
  const sel = L.plan({files: book, policy: {mode: 'selected', selectedFormats: ['mobi']}}); assert.deepEqual(chosen(sel), ['a.mobi']);
});
test('unknown formats and media are kept rather than silently dropped; supplements are configurable', () => {
  const odd = files([[1, {format: 'azw3', fileName: 'x.azw3'}], [2, {itemId: 'item-1', format: 'unknown', fileName: 'x.bin'}]]);
  const p = L.plan({files: odd}); assert.deepEqual(chosen(p), ['x.azw3', 'x.bin']); assert.equal(p.notes[0].note, 'no-preferred-format');
  const game = files([[1, {contentType: 'unknown', format: 'zip', fileName: 'g.zip'}], [2, {itemId: 'item-1', contentType: 'unknown', format: 'exe', fileName: 'g.exe'}]]);
  assert.deepEqual(chosen(L.plan({files: game})), ['g.exe', 'g.zip']);
  const sup = files([[1, {}], [2, {itemId: 'item-1', supplemental: true, format: 'zip', label: 'Supplement', fileName: 'extras.zip'}]]);
  assert.deepEqual(chosen(L.plan({files: sup})), ['extras.zip', 'synthetic_title_1.epub']);
  const without = L.plan({files: sup, policy: {supplemental: false}}); assert.deepEqual(chosen(without), ['synthetic_title_1.epub']); assert.equal(without.excluded[0].reason, 'supplemental-excluded');
});
test('duplicates, sizes, history and conflicts are reported; planning is deterministic', () => {
  const md5 = 'f'.repeat(32);
  const list = files([[1, {checksums: {md5}, fileName: 'same.epub'}], [2, {itemId: 'item-1', checksums: {md5}, fileName: 'same-copy.epub'}], [3, {expectedSize: null, fileName: 'n.epub'}],
    [4, {itemTitle: 'Clash A', fileName: 'book.epub'}], [5, {itemTitle: 'Clash B', fileName: 'book.epub'}], [6, {fileName: 'done.epub'}], [7, {fileName: 'changed.epub'}]]);
  const history = new Map([[list[5].fileKey, {signature: L.signature(list[5])}], [list[6].fileKey, {signature: 'md5:' + '0'.repeat(32)}]]);
  const p = L.plan({files: [...list, list[0]], history, root: 'Humble Library'});
  assert.deepEqual(copy(p.duplicates), [list[0].fileKey]);
  assert.equal(p.excluded.filter(x => x.reason === 'duplicate-content').length, 1);
  const status = Object.fromEntries(p.entries.map(e => [e.file.fileName, e.status]));
  assert.equal(status['done.epub'], 'completed-before'); assert.equal(status['changed.epub'], 'changed-since-download');
  assert.equal(p.summary.unknownSize, 1); assert.equal(p.summary.completedBefore, 1);
  const clash = copy(p.entries.filter(e => e.file.fileName === 'book.epub').map(e => e.target).sort());
  assert.deepEqual(clash, ['Humble Library/Books/Synthetic Book Bundle/Clash A/book.epub', 'Humble Library/Books/Synthetic Book Bundle/Clash B/book.epub']);
  for (const e of p.entries) assert(L.validRelativePath(e.target), e.target);
  const again = L.plan({files: [...list].reverse(), history, root: 'Humble Library'});
  assert.deepEqual(new Map(again.entries.map(e => [e.file.fileKey, e.target])), new Map(p.entries.map(e => [e.file.fileKey, e.target])));
  assert.equal(L.plan({files: list, history, policy: {redownload: true}}).entries.find(e => e.file.fileName === 'done.epub').include, true);
});
test('identical titles that still collide get a stable suffix; long names stay within limits', () => {
  const list = files([[1, {itemTitle: 'Same', fileName: 'x.epub'}], [2, {itemTitle: 'Same', fileName: 'x.epub'}], [3, {purchaseTitle: 'P'.repeat(300), itemTitle: 'T'.repeat(300), fileName: 'y'.repeat(200) + '.pdf'}]]);
  const p = L.plan({files: list, root: 'Humble Library'}), targets = p.entries.map(e => e.target);
  assert.equal(new Set(targets.map(t => t.toLowerCase())).size, 3);
  assert(targets.some(t => /x \[[0-9a-f]{6}\]\.epub$/u.test(t)));
  for (const t of targets) assert(L.validRelativePath(t) && [...t].length <= L.LIMITS.path, t);
});

// ------------------------------------------------------------ engine
test('vertical slice: queued file -> fresh link -> native download -> recorded completion, without storing links', async () => {
  const s = setup(); const r = await s.engine.enqueue([entry(file(1))]);
  assert.equal(r.added, 1); await settle();
  assert.equal(s.api.calls.length, 1);
  assert.deepEqual(copy(s.api.calls[0]), {op: 'download', url: 'https://dl.example/SIGNED-item-1?token=SYNTHETIC_SECRET', filename: 'Humble Library/Books/Synthetic Book Bundle/synthetic_title_1.epub', conflictAction: 'uniquify', saveAs: false});
  assert.deepEqual(await states(s.engine), {'item-1': 'downloading'});
  await s.engine.changed(s.api.finish(1, 100)); await settle();
  assert.deepEqual(await states(s.engine), {'item-1': 'completed'});
  const h = (await s.engine.history()).get(file(1).fileKey);
  assert.equal(h.evidence, 'browser-reported-complete'); assert.equal(h.sizeCheck, 'matches-expected'); assert.equal(h.checksumVerified, false); assert.equal(h.renamedByBrowser, false);
  noSecrets(s.area);
  const status = JSON.stringify(await s.engine.status()); assert(!status.includes('SYNTHETIC_SECRET') && !status.includes('providerRef') && !status.includes('Users'));
});
test('duplicate queue entries and earlier completions are skipped unless a redownload is requested', async () => {
  const s = setup(); await s.engine.enqueue([entry(file(1)), entry(file(1))]); await settle();
  assert.equal((await s.engine.enqueue([entry(file(1))])).skipped[0].reason, 'already-queued');
  await s.engine.changed(s.api.finish(1)); await settle();
  assert.equal((await s.engine.enqueue([entry(file(1))])).skipped[0].reason, 'completed-before');
  // A re-uploaded file (new checksum) is not covered by the earlier completion.
  assert.equal((await s.engine.enqueue([entry(file(1, {checksums: {md5: 'e'.repeat(32)}}))])).added, 1);
  await settle(); await s.engine.changed(s.api.finish(2)); await settle();
  assert.equal((await s.engine.enqueue([entry(file(1, {checksums: {md5: 'e'.repeat(32)}}))], {redownload: true})).added, 1);
  for (const bad of [{file: file(2), target: '../escape.epub'}, {file: file(2), target: 'C:/x.epub'}, {file: {...file(2), provider: 'other'}, target: 'a/b.epub'}, {file: {}, target: 'a/b.epub'}]) assert.equal((await s.engine.enqueue([bad])).added, 0);
});
test('concurrency is bounded and the queue drains as downloads finish', async () => {
  const s = setup(); await s.engine.enqueue([1, 2, 3, 4, 5].map(n => entry(file(n)))); await settle();
  assert.equal(s.api.calls.length, 2);
  await s.engine.changed(s.api.finish(1)); await settle(); assert.equal(s.api.calls.length, 3);
  for (const id of [2, 3]) await s.engine.changed(s.api.finish(id)); await settle(); assert.equal(s.api.calls.length, 5);
  for (const id of [4, 5]) await s.engine.changed(s.api.finish(id)); await settle();
  assert.equal((await s.engine.status()).counts.completed, 5);
  assert.deepEqual(copy(s.acquired.map(i => i.file.itemId)), ['item-1', 'item-2', 'item-3', 'item-4', 'item-5']);
});
test('sign-in and account failures pause work instead of retrying unauthenticated requests', async () => {
  for (const code of ['signin', 'account']) {
    const s = setup({results: [{ok: false, code}]}); await s.engine.enqueue([1, 2, 3].map(n => entry(file(n)))); await settle();
    const st = await s.engine.status();
    assert.equal(st.blocked.reason, code); assert.equal(st.counts['needs-signin'], 1); assert.equal(s.api.calls.length, 1, 'the second claimed file still downloads');
    await s.engine.pump(); await settle(); assert.equal(s.acquired.length, 2, 'no further link requests while blocked');
    await s.engine.command('resume-all'); await settle(); assert.equal(s.acquired.length, 3);
    // Retrying the paused file queues it behind the two transfers already using both slots.
    await s.engine.command('retry', st.items.filter(i => i.state === 'needs-signin').map(i => i.id)); await settle();
    assert.equal((await states(s.engine))['item-1'], 'queued');
    await s.engine.changed(s.api.finish(1)); await settle(); assert.equal(s.acquired.length, 4);
  }
});
test('a missing Humble tab holds the queue until a provider tab registers', async () => {
  let available = false; const s = setup({results: () => available ? null : {ok: false, code: 'provider-unavailable'}});
  await s.engine.enqueue([entry(file(1))]); await settle();
  assert.equal((await s.engine.status()).blocked.reason, 'provider-unavailable'); assert.equal((await states(s.engine))['item-1'], 'queued');
  available = true; await s.engine.unblock(['provider-unavailable']); await settle();
  assert.equal((await states(s.engine))['item-1'], 'downloading');
});
test('rate limits, transient failures, bounded retries and partial failure', async () => {
  const s = setup({settings: {concurrency: 3, backoffMs: [1000, 2000, 4000], maxAttempts: 3}, results: item => item.file.itemId === 'item-2' ? {ok: false, code: 'transient'} : item.file.itemId === 'item-3' ? {ok: false, code: 'not-entitled'} : null});
  await s.engine.enqueue([1, 2, 3, 4].map(n => entry(file(n)))); await settle();
  let st = await states(s.engine);
  assert.equal(st['item-2'], 'retry-wait'); assert.equal(st['item-3'], 'unresolved');
  for (let n = 0; n < 4; n++) { s.clock.t += 5000; await s.engine.pump(); await settle(); }
  st = await states(s.engine);
  assert.equal(st['item-2'], 'failed'); assert.equal(st['item-1'], 'downloading'); assert.equal(st['item-4'], 'downloading');
  assert.equal(s.acquired.filter(i => i.file.itemId === 'item-2').length, 3);
  const r = setup({results: [{ok: false, code: 'rate-limited', retryAfterMs: 600000}]}); await r.engine.enqueue([1, 2].map(n => entry(file(n)))); await settle();
  const rs = await r.engine.status(); assert(rs.cooldownUntil >= r.clock.t + 600000); assert.equal(rs.items[0].state, 'retry-wait');
  r.clock.t += 60000; await r.engine.pump(); await settle(); assert.equal(r.acquired.length, 2, 'nothing new during the cooldown');
});
test('unexpected link hosts and browser rejections never become downloads', async () => {
  const s = setup({results: [{ok: true, url: 'https://evil.example/file.epub'}, {ok: true, url: 'https://user:pass@dl.example/x'}, {ok: true, url: 'not a url'}]});
  await s.engine.enqueue([1, 2, 3].map(n => entry(file(n)))); await settle();
  assert.equal(s.api.calls.length, 0); assert.deepEqual(Object.values(await states(s.engine)), ['unresolved', 'unresolved', 'unresolved']);
  const b = setup(); b.api.reject = 'filename must not contain illegal characters'; await b.engine.enqueue([entry(file(1))]); await settle();
  const item = (await b.engine.status()).items[0]; assert.equal(item.state, 'failed'); assert.match(item.error, /^browser-rejected/u);
});
test('interrupted downloads resume, re-sign after link failures, and respect browser cancellation and disk errors', async () => {
  const s = setup({settings: {concurrency: 4, backoffMs: [1000, 1000, 1000, 1000]}}); await s.engine.enqueue([1, 2, 3, 4].map(n => entry(file(n)))); await settle();
  // Network loss on a resumable transfer continues the same download.
  await s.engine.changed(s.api.interrupt(1, 'NETWORK_FAILED', true)); await settle();
  s.clock.t += 2000; await s.engine.pump(); await settle();
  assert(s.api.calls.some(c => c.op === 'resume' && c.id === 1)); assert.equal(s.acquired.filter(i => i.file.itemId === 'item-1').length, 1);
  // An expired or refused link needs a fresh one: the partial transfer is discarded.
  await s.engine.changed(s.api.interrupt(2, 'SERVER_FORBIDDEN', true)); await settle();
  s.clock.t += 2000; await s.engine.pump(); await settle();
  assert(s.api.calls.some(c => c.op === 'cancel' && c.id === 2)); assert.equal(s.acquired.filter(i => i.file.itemId === 'item-2').length, 2);
  const st = await s.engine.status();
  assert.equal(st.items.find(i => i.fileKey.includes('item-2')).state, 'downloading');
  await s.engine.changed(s.api.interrupt(3, 'USER_CANCELED')); await settle();
  assert.equal((await states(s.engine))['item-3'], 'cancelled');
  const d = setup(); await d.engine.enqueue([1, 2, 3].map(n => entry(file(n)))); await settle();
  await d.engine.changed(d.api.interrupt(1, 'FILE_NO_SPACE')); await settle();
  const ds = await d.engine.status(); assert.equal(ds.blocked.reason, 'disk-full'); assert.equal(ds.items[0].state, 'failed'); assert.equal(d.acquired.length, 2);
});
test('user pause, resume, cancel and retry', async () => {
  const s = setup(); await s.engine.enqueue([1, 2, 3].map(n => entry(file(n)))); await settle();
  let items = (await s.engine.status()).items;
  await s.engine.command('pause', [items[0].id]); assert.equal((await states(s.engine))['item-1'], 'paused'); assert(s.api.calls.some(c => c.op === 'pause'));
  s.api.items.get(1).canResume = true; await s.engine.command('resume', [items[0].id]); assert.equal((await states(s.engine))['item-1'], 'downloading');
  await s.engine.command('cancel', [items[2].id]); await settle(); assert.equal((await states(s.engine))['item-3'], 'cancelled');
  await s.engine.command('retry', [items[2].id]); await settle(); assert.notEqual((await states(s.engine))['item-3'], 'cancelled');
  await s.engine.command('pause-all'); assert.equal((await s.engine.status()).paused, true);
  await s.engine.enqueue([entry(file(9))]); await settle(); assert.equal((await states(s.engine))['item-9'], 'queued');
  await s.engine.command('cancel', [items[0].id]); assert.equal((await s.engine.command('pause', [items[0].id])).changed, 0, 'a cancelled file cannot be paused');
});
test('Firefox-style pause (interrupted, USER_CANCELED, paused) is a pause, not a cancellation', async () => {
  const s = setup(); await s.engine.enqueue([entry(file(1))]); await settle();
  const id = (await s.engine.status()).items[0].id;
  await s.engine.command('pause', [id]);
  Object.assign(s.api.items.get(1), {state: 'interrupted', error: 'USER_CANCELED', paused: true, canResume: true});
  await s.engine.changed({id: 1, state: {previous: 'in_progress', current: 'interrupted'}, error: {current: 'USER_CANCELED'}, paused: {current: true}}); await settle();
  assert.equal((await states(s.engine))['item-1'], 'paused');
  // A browser-initiated pause reported the same way, then a restart, still reads as paused.
  const restarted = s.make(); await restarted.pump(); await settle(); assert.equal((await states(restarted))['item-1'], 'paused');
  await restarted.command('resume', [id]); assert.equal((await states(restarted))['item-1'], 'downloading');
  await restarted.changed(s.api.finish(1)); await settle(); assert.equal((await states(restarted))['item-1'], 'completed');
  // A genuine cancellation in the browser (not paused) is still a cancellation.
  const c = setup(); await c.engine.enqueue([entry(file(2))]); await settle();
  await c.engine.changed(c.api.interrupt(1, 'USER_CANCELED')); await settle(); assert.equal((await states(c.engine))['item-2'], 'cancelled');
});
test('a file cancelled while its link is requested is never started', async () => {
  let release; const gate = new Promise(r => { release = r; });
  const s = setup({results: async () => { await gate; return null; }}); await s.engine.enqueue([entry(file(1))]); await settle();
  assert.equal((await states(s.engine))['item-1'], 'signing');
  await s.engine.command('cancel', [(await s.engine.status()).items[0].id]); release(); await settle();
  assert.equal(s.api.calls.length, 0); assert.equal((await states(s.engine))['item-1'], 'cancelled');
});
test('restart reconciliation adopts, restarts or flags interrupted starts without duplicating downloads', async () => {
  const area = memoryArea(), api = fakeDownloads();
  const s = setup({area, api}); await s.engine.enqueue([1, 2, 3, 4, 5].map(n => entry(file(n)))); await settle();
  await s.engine.changed(s.api.finish(1)); await settle(); // 3 starts now
  // Simulate a background stopped at each critical point by editing saved state.
  const shards = Object.keys(area.data).filter(k => k.startsWith('dlq:humble:'));
  const edit = (itemId, patch) => { for (const k of shards) for (const it of Object.values(area.data[k])) if (it.file.itemId === itemId) Object.assign(it, patch); };
  edit('item-2', {state: 'starting', downloadId: null, startedAt: new Date(s.clock.t).toISOString()}); // browser started id 2, id not yet saved
  edit('item-3', {state: 'signing', downloadId: null});                                                  // link request in flight
  edit('item-4', {state: 'starting', downloadId: null, startedAt: new Date(s.clock.t).toISOString()}); // never reached the browser
  edit('item-5', {state: 'queued', downloadId: null});
  api.items.delete(3); // the browser never saw the third (it was the one in 'signing')
  api.finish(2, 100);
  const calls = api.calls.length;
  const restarted = s.make(); await restarted.pump(); await settle();
  const st = await states(restarted);
  assert.equal(st['item-2'], 'completed', 'the saved start was adopted, not repeated');
  assert.equal(api.calls.slice(calls).filter(c => c.op === 'download').length, 2, 'only the two never-started files are started again');
  assert.equal(api.calls.slice(calls).filter(c => c.op === 'download' && c.filename.endsWith('synthetic_title_2.epub')).length, 0);
  // Two browser downloads that both fit a lost start: the user decides.
  const a2 = memoryArea(), api2 = fakeDownloads(); const t = setup({area: a2, api: api2}); await t.engine.enqueue([entry(file(7))]); await settle();
  for (const k of Object.keys(a2.data).filter(k => k.startsWith('dlq:humble:'))) for (const it of Object.values(a2.data[k])) Object.assign(it, {state: 'starting', downloadId: null, startedAt: new Date(t.clock.t).toISOString()});
  await api2.download({url: 'https://dl.example/x', filename: entry(file(7)).target.replace('.epub', ' (1).epub')});
  const again = t.make(); await again.pump(); await settle();
  const item = (await again.status()).items[0]; assert.equal(item.state, 'failed'); assert.equal(item.error, 'ambiguous-start');
});
test('only this extension’s download of the planned file is adopted, trusted or reported present', async () => {
  const EXT = 'validation-extension', area = memoryArea(), api = fakeDownloads({extensionId: EXT});
  const clock = {t: Date.parse('2026-12-01T00:00:00Z')}, acquired = [];
  const provider = {id: 'humble', allowUrl: u => u.hostname === 'dl.example', async acquire(item) { acquired.push(item.file.itemId); return {ok: true, url: `https://dl.example/${item.file.itemId}?token=SYNTHETIC_SECRET`}; }};
  const make = () => L.createEngine({area, downloads: api, provider, extensionId: EXT, account: async () => ACCOUNT, now: () => clock.t});
  const engine = make(); await engine.enqueue([1, 2].map(n => entry(file(n)))); await settle();
  // Restart after the browser may have started item 1, but before its ID was saved. The only
  // downloads with its name were started by the user and by another extension: neither is adopted.
  const shards = Object.keys(area.data).filter(k => k.startsWith('dlq:humble:'));
  for (const k of shards) for (const it of Object.values(area.data[k])) if (it.file.itemId === 'item-1') Object.assign(it, {state: 'starting', downloadId: null, startedAt: new Date(clock.t).toISOString()});
  api.items.delete(1);
  const userCopy = api.foreign(entry(file(1)).target), otherExtension = api.foreign(entry(file(1)).target, {byExtensionId: 'another-extension'});
  const restarted = make(); await restarted.pump(); await settle();
  let item = (await restarted.status()).items.find(i => i.fileKey === file(1).fileKey);
  assert.equal(item.state, 'downloading'); assert.equal(acquired.filter(i => i === 'item-1').length, 2, 'started again with a fresh link instead of adopting another download');
  for (const id of [userCopy, otherExtension]) api.finish(id, 100);
  // Firefox may number downloads afresh after a browser restart: item 2's saved ID now names an
  // unrelated download. Its completion is not item 2's completion; item 2 is requested again.
  const saved = [...Object.values(area.data).flatMap(v => typeof v === 'object' && v ? Object.values(v) : [])].find(it => it?.file?.itemId === 'item-2');
  api.items.set(saved.downloadId, {...api.items.get(saved.downloadId), filename: 'C:\\Users\\tester\\Downloads\\holiday.jpg', byExtensionId: undefined});
  await restarted.changed(api.finish(saved.downloadId, 5)); await settle();
  assert(!(await restarted.history()).has(file(2).fileKey), 'an unrelated download never records a completion');
  await restarted.pump(); await settle();
  assert.equal(acquired.filter(i => i === 'item-2').length, 1, 'a lost download waits for the retry backoff');
  clock.t += 5000; await restarted.pump(); await settle();
  assert.equal(acquired.filter(i => i === 'item-2').length, 2, 'item 2 is downloaded again');
  // Presence counts only this extension's copy of the planned file.
  const own = (await restarted.status()).items.find(i => i.fileKey === file(1).fileKey);
  await restarted.changed(api.finish([...api.items.values()].find(d => d.byExtensionId === EXT && d.filename.endsWith('synthetic_title_1.epub')).id, 100)); await settle();
  assert.equal((await restarted.status()).items.find(i => i.id === own.id).state, 'completed');
  for (const d of api.items.values()) if (d.byExtensionId === EXT && d.filename.endsWith('synthetic_title_1.epub')) d.exists = false;
  assert.equal((await restarted.presence([file(1).fileKey]))[file(1).fileKey], 'browser-reports-missing', 'the user’s and the other extension’s copies do not count');
});
// Live Chrome on Windows (Phase 2): an EPUB served as application/zip was saved as ".zip". The
// engine took its own download for an unrelated one and restarted it at once, without limit.
test('a file the browser saves under another extension completes once; a lost download is retried with a limit', async () => {
  const EXT = 'validation-extension', area = memoryArea(), api = fakeDownloads({extensionId: EXT});
  const clock = {t: Date.parse('2026-12-01T00:00:00Z')}, acquired = [];
  const provider = {id: 'humble', allowUrl: u => u.hostname === 'dl.example', async acquire(item) { acquired.push(item.file.itemId); return {ok: true, url: `https://dl.example/${item.file.itemId}?token=SYNTHETIC_SECRET`}; }};
  const engine = L.createEngine({area, downloads: api, provider, extensionId: EXT, account: async () => ACCOUNT, now: () => clock.t});
  await engine.enqueue([1, 2].map(n => entry(file(n)))); await settle();
  const ids = [...api.items.keys()];
  // Chrome's renaming, including its " (n)" suffix: the stem and folder are kept, the extension is not.
  for (const id of ids) { const d = api.items.get(id); d.filename = d.filename.replace(/\.epub$/u, id === ids[1] ? ' (1).zip' : '.zip'); }
  for (const id of ids) { await engine.changed(api.finish(id, 100)); await settle(); }
  assert.deepEqual(await states(engine), {'item-1': 'completed', 'item-2': 'completed'});
  for (let n = 0; n < 5; n++) { clock.t += 600000; await engine.pump(); await settle(); }
  assert.deepEqual(acquired, ['item-1', 'item-2'], 'each file is downloaded exactly once');
  assert.equal((await engine.history()).get(file(1).fileKey).renamedByBrowser, true);
  assert.equal((await engine.presence([file(1).fileKey]))[file(1).fileKey], 'browser-reports-present');
  // A download that keeps vanishing is retried after a wait, and stops after the attempt limit.
  await engine.enqueue([entry(file(3))]); await settle();
  for (let n = 0; n < 20; n++) {
    const it = (await engine.status()).items.find(i => i.fileKey === file(3).fileKey);
    // Its saved ID comes to name an unrelated download (as after a Firefox renumbering).
    if (it.state === 'downloading') { const d = [...api.items.values()].find(x => x.filename.includes('synthetic_title_3') && x.state === 'in_progress'); d.filename = 'C:\\Users\\tester\\Downloads\\holiday.jpg'; await engine.changed(api.finish(d.id, 5)); await settle(); }
    await engine.pump(); await settle(); clock.t += 600000;
  }
  assert.equal(acquired.filter(i => i === 'item-3').length, 4, 'at most maxAttempts tries');
  assert.equal((await engine.status()).items.find(i => i.fileKey === file(3).fileKey).state, 'failed');
});
test('restart reconciles downloads that finished, failed or vanished while the background was stopped', async () => {
  const area = memoryArea(), api = fakeDownloads(); const s = setup({area, api, settings: {backoffMs: [1000]}});
  await s.engine.enqueue([1, 2].map(n => entry(file(n)))); await settle();
  api.finish(1, 90); api.items.delete(2);
  const restarted = s.make(); await restarted.pump(); await settle();
  const st = await restarted.status();
  assert.equal(st.items[0].state, 'completed'); assert.equal((await restarted.history()).get(file(1).fileKey).sizeCheck, 'differs-from-expected');
  // A transfer removed from the browser's list is requested again with a fresh link, after the backoff.
  assert.equal(st.items[1].state, 'retry-wait'); assert.equal(st.items[1].error, 'download-removed-from-browser');
  s.clock.t += 1000; await restarted.pump(); await settle();
  assert.equal((await restarted.status()).items[1].state, 'downloading'); assert.equal(s.acquired.filter(i => i.file.itemId === 'item-2').length, 2);
});
test('work never runs under another saved account and resumes when that account is active again', async () => {
  const s = setup(); s.setAccount(OTHER); await s.engine.enqueue([entry(file(1))]); await settle();
  assert.equal(s.acquired.length, 0); assert.equal((await s.engine.status()).items[0].held, true);
  s.setAccount(null); await s.engine.pump(); await settle(); assert.equal(s.acquired.length, 0);
  s.setAccount(ACCOUNT); await s.engine.pump(); await settle(); assert.equal(s.acquired.length, 1);
});
test('without the downloads permission nothing starts; granting it later continues the queue', async () => {
  const area = memoryArea(), api = fakeDownloads(); const s = setup({area, api});
  const off = s.make(null); await off.enqueue([entry(file(1))]); await settle();
  assert.equal(s.acquired.length, 0); assert.equal((await off.status()).enabled, false);
  off.setDownloads(api); await off.reconcile(); await settle(); assert.equal(api.calls.length, 1);
  off.setDownloads(null); await off.changed(api.finish(1)); await settle(); assert.equal((await off.status()).items[0].state, 'downloading', 'events are ignored while revoked');
  off.setDownloads(api); await off.reconcile(); await settle(); assert.equal((await off.status()).items[0].state, 'completed', 'and reconciled when granted again');
});
test('a missed completion event is picked up by the next scheduled pump', async () => {
  const s = setup(); await s.engine.enqueue([entry(file(1))]); await settle();
  s.api.finish(1, 100); // the browser finished, but no event reached the engine
  await s.engine.pump(); await settle();
  assert.equal((await states(s.engine))['item-1'], 'completed');
});
test('state transitions are explicit', () => {
  for (const [from, list] of Object.entries(L.TRANSITIONS)) { assert(L.STATES.includes(from)); for (const to of list) assert(L.STATES.includes(to), to); }
  assert.deepEqual(copy(L.TRANSITIONS.completed), []);
});
test('large synthetic library: planning and queue storage stay bounded', async () => {
  const many = [];
  for (let p = 0; p < 3000; p++) for (let i = 0; i < 4; i++) for (const [fmt, ext] of [['epub', 'epub'], ['pdf', 'pdf'], ['mobi', 'mobi']]) {
    const n = p * 10 + i;
    many.push(L.normalizeFile(file(n, {fileKey: `humble:i${n}:${fmt}`, purchaseId: `purchase-${p}`, purchaseTitle: `Bundle ${p}`, itemId: `i${n}`, itemTitle: `Title ${n}`, format: fmt, fileName: `title_${n}.${ext}`, checksums: {md5: (n * 3 + ext.length).toString(16).padStart(32, '0')}})));
  }
  const start = performance.now(), p = L.plan({files: many, root: 'Humble Library'}), planMs = performance.now() - start;
  assert.equal(many.length, 36000); assert.equal(p.summary.files, 12000);
  const area = memoryArea(), s = setup({area, api: fakeDownloads()}); s.engine.setDownloads(null);
  const t0 = performance.now(); await s.engine.enqueue(p.entries.map(e => ({file: e.file, target: e.target}))); const enqueueMs = performance.now() - t0;
  const total = JSON.stringify(area.data).length; area.reset();
  const one = (await s.engine.status()).items[0].id; const t1 = performance.now(); await s.engine.command('pause', [one]); const transitionMs = performance.now() - t1;
  console.log(`# 36,000 files planned in ${planMs.toFixed(0)} ms; 12,000 queued in ${enqueueMs.toFixed(0)} ms; queue storage ${(total / 1048576).toFixed(1)} MiB; one transition wrote ${(area.writtenBytes / 1024).toFixed(0)} KiB in ${transitionMs.toFixed(0)} ms`);
  assert(planMs < 5000, 'planning stays interactive'); assert(area.writtenBytes < total / 10, 'a transition rewrites one shard, not the whole queue');
});
test('release source keeps test-only hooks inert', () => {
  const humble = fs.readFileSync(new URL('../download-humble.js', import.meta.url), 'utf8');
  assert.equal(humble.split('const TEST_ORIGINS = Object.freeze([]);').length, 2);
});
