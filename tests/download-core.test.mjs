import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {load, fakeDownloads, file, copy, settle, ACCOUNT, OTHER} from './download-fixture.mjs';

const CORE = ['download-store.js', 'download-paths.js', 'download-core.js'];
const ctx = load(CORE), L = ctx.LibraryDownloads, S = ctx.LibraryDownloadStore, P = ctx.LibraryDownloadPaths;
const TARGET = 'Humble Library/Books/Synthetic Book Bundle';
const entry = f => ({file: f, target: `${TARGET}/${f.fileName}`});
const EXT = 'this-extension';

// An engine on a memory store; make() builds another engine on the same store (a restart).
function setup({results = [], settings = {}, db = S.memory(), api = fakeDownloads({extensionId: EXT}), account = ACCOUNT, engineLib = L} = {}) {
  const clock = {t: Date.parse('2026-12-01T00:00:00Z')}, acquired = [];
  let active = account;
  const provider = {id: 'humble', allowUrl: u => u.hostname === 'dl.example',
    async acquire(item) { acquired.push(copy(item)); const r = typeof results === 'function' ? await results(item) : results.shift(); return r ?? {ok: true, url: `https://dl.example/SIGNED-${item.file.itemId}-${item.initiations}-${acquired.length}?token=SYNTHETIC_SECRET`}; }};
  const make = (downloads = api, extra = {}) => engineLib.createEngine({db, downloads, provider, extensionId: EXT, account: async () => active, now: () => clock.t, settings, ...extra});
  return {engine: make(), make, db, api, clock, acquired, setAccount: a => { active = a; }};
}
const byItem = list => Object.fromEntries(list.map(i => [i.fileKey.split(':')[1], i.state]));
const states = async engine => byItem((await engine.status({states: L.STATES, limit: 100000})).items);
const items = async engine => (await engine.status({states: L.STATES, limit: 100000})).items;
const downloadsStarted = api => api.calls.filter(c => c.op === 'download').length;
const noSecrets = db => { const text = JSON.stringify(db.snapshot()); assert(!text.includes('SYNTHETIC_SECRET') && !text.includes('dl.example'), 'signed links must not be stored'); assert(!text.includes('C:\\\\Users'), 'browser paths must not be stored'); };
// Edit stored queue entries (a background stopped at a chosen point).
async function edit(db, itemId, patch, attemptPatch = null) {
  await db.tx(['queue', 'attempts'], 'readwrite', async t => {
    for (const it of await t.query('queue', {})) if (it.file.itemId === itemId) {
      await t.put('queue', {...it, ...patch});
      if (attemptPatch && it.attemptId) { const a = await t.get('attempts', it.attemptId); await t.put('attempts', {...a, ...attemptPatch}); }
    }
  });
}
const browserIdOf = async (db, itemId) => (await db.tx(['queue'], 'readonly', t => t.query('queue', {}))).find(it => it.file.itemId === itemId)?.downloadId;

// ------------------------------------------------------------ paths and files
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
// Paths as the background computes them: per purchase, over all of its files.
function pathsFor(list, organization = {}) {
  const policy = P.normalizeOrganization(organization), out = new Map(), byPurchase = new Map();
  for (const f of list) { if (!byPurchase.has(f.purchaseId)) byPurchase.set(f.purchaseId, []); byPurchase.get(f.purchaseId).push(f); }
  for (const group of byPurchase.values()) for (const [k, v] of P.purchasePaths({files: group, purchase: {title: group[0].purchaseTitle, purchasedAt: null, itemKinds: {}}, policy, folder: P.bundleFolder({title: group[0].purchaseTitle}, policy)}).paths) out.set(k, v);
  return out;
}
const planOf = (list, o = {}) => L.plan({files: list, paths: pathsFor(list), ...o});
const chosen = p => copy(p.entries.filter(e => e.include).map(e => e.file.fileName).sort());
test('preferred formats follow content-type policy without collapsing distinct files', () => {
  const book = files([[1, {format: 'pdf', fileName: 'a.pdf'}], [2, {itemId: 'item-1', format: 'epub', fileName: 'a.epub'}], [3, {itemId: 'item-1', format: 'mobi', fileName: 'a.mobi'}]]);
  assert.deepEqual(chosen(planOf(book)), ['a.epub']);
  const comic = files([[1, {contentType: 'comic', format: 'pdf', fileName: 'c.pdf'}], [2, {itemId: 'item-1', contentType: 'comic', format: 'cbr', fileName: 'c.cbr'}], [3, {itemId: 'item-1', contentType: 'comic', format: 'cbz', fileName: 'c.cbz'}]]);
  assert.deepEqual(chosen(planOf(comic)), ['c.cbz']);
  const volumes = files([[1, {contentType: 'comic', format: 'cbz', fileName: 'vol1.cbz', expectedSize: 10}], [2, {itemId: 'item-1', contentType: 'comic', format: 'cbz', label: 'CBZ (HD)', fileName: 'vol1_hd.cbz', expectedSize: 900}], [3, {itemId: 'item-1', contentType: 'comic', format: 'pdf', fileName: 'vol1.pdf'}]]);
  const v = planOf(volumes);
  assert.deepEqual(chosen(v), ['vol1.cbz', 'vol1_hd.cbz']); assert.equal(v.notes[0].note, 'multiple-files-same-format');
  const audio = files([1, 2, 3].map(n => [n, {itemId: 'item-1', contentType: 'audiobook', format: 'mp3', fileName: `part${n}.zip`}]).concat([[4, {itemId: 'item-1', contentType: 'audiobook', format: 'flac', fileName: 'all.flac'}]]));
  assert.deepEqual(chosen(planOf(audio)), ['part1.zip', 'part2.zip', 'part3.zip']);
  // An audiobook delivered only as a ZIP archive is that audiobook, kept as a ZIP.
  assert.deepEqual(chosen(planOf(files([[1, {contentType: 'audiobook', format: 'zip', fileName: 'book.zip'}]]))), ['book.zip']);
  assert.deepEqual(chosen(planOf(book, {policy: {mode: 'all'}})), ['a.epub', 'a.mobi', 'a.pdf']);
  assert.deepEqual(chosen(planOf(book, {policy: {keepAllPreferred: ['book']}})), ['a.epub', 'a.pdf']);
  assert.deepEqual(chosen(planOf(book, {policy: {mode: 'selected', selectedFormats: ['mobi']}})), ['a.mobi']);
});
test('companion files (source code, extras) are kept beside the preferred edition', () => {
  const tech = files([[1, {format: 'epub', fileName: 'code.epub'}], [2, {itemId: 'item-1', format: 'pdf', fileName: 'code.pdf'}], [3, {itemId: 'item-1', format: 'zip', label: 'Download', fileName: 'source-code.zip'}]]);
  const p = planOf(tech);
  assert.deepEqual(chosen(p), ['code.epub', 'source-code.zip']); assert(p.notes.some(n => n.note === 'companion-files-kept'));
});
test('books, comics and audio can independently select formats without changing other media', () => {
  const list = files([
    [1, {format: 'epub', fileName: 'book.epub', contentType: 'book', itemId: 'book'}],
    [2, {format: 'pdf', fileName: 'book.pdf', contentType: 'book', itemId: 'book'}],
    [3, {format: 'mobi', fileName: 'book.mobi', contentType: 'book', itemId: 'book'}],
    [4, {format: 'cbz', fileName: 'comic.cbz', contentType: 'comic', itemId: 'comic'}],
    [5, {format: 'pdf', fileName: 'comic.pdf', contentType: 'comic', itemId: 'comic'}],
    [6, {format: 'mp3', fileName: 'audio1.mp3', contentType: 'audiobook', itemId: 'audio'}],
    [7, {format: 'mp3', fileName: 'audio2.mp3', contentType: 'audiobook', itemId: 'audio'}],
    [8, {format: 'flac', fileName: 'audio.flac', contentType: 'audiobook', itemId: 'audio'}],
    [9, {format: 'zip', fileName: 'software.zip', contentType: 'software', itemId: 'software'}],
    [10, {format: 'zip', fileName: 'book-extra.zip', contentType: 'book', itemId: 'book', supplemental: true}]
  ]);
  const policy = {formatModes: {book: 'selected', comic: 'all', audiobook: 'preferred'},
    preferences: {book: ['epub', 'mobi'], comic: ['cbz'], audiobook: ['wav', 'mp3']}};
  assert.deepEqual(chosen(planOf(list, {policy})), ['audio1.mp3', 'audio2.mp3', 'book-extra.zip', 'book.epub', 'book.mobi', 'comic.cbz', 'comic.pdf', 'software.zip']);
  const noEdition = planOf(list, {policy: {...policy, preferences: {...policy.preferences, book: ['azw3']}, supplemental: false}});
  assert(noEdition.notes.some(note => note.itemId === 'book' && note.note === 'no-selected-format'));
  assert(!noEdition.entries.some(e => e.file.itemId === 'book'));
  const legacy = planOf(list, {policy: {mode: 'selected', selectedFormats: ['flac']}});
  assert.deepEqual(chosen(legacy), ['audio.flac', 'book-extra.zip'], 'existing global selections keep their original behavior');
});
test('unknown formats and media are kept rather than silently dropped; supplements are configurable', () => {
  const odd = files([[1, {format: 'azw3', fileName: 'x.azw3'}], [2, {itemId: 'item-1', format: 'unknown', fileName: 'x.bin'}]]);
  const p = planOf(odd); assert.deepEqual(chosen(p), ['x.azw3', 'x.bin']); assert.equal(p.notes[0].note, 'no-preferred-format');
  const game = files([[1, {contentType: 'unknown', format: 'zip', fileName: 'g.zip'}], [2, {itemId: 'item-1', contentType: 'unknown', format: 'exe', fileName: 'g.exe'}]]);
  assert.deepEqual(chosen(planOf(game)), ['g.exe', 'g.zip']);
  const sup = files([[1, {}], [2, {itemId: 'item-1', supplemental: true, format: 'zip', label: 'Supplement', fileName: 'extras.zip'}]]);
  assert.deepEqual(chosen(planOf(sup)), ['extras.zip', 'synthetic_title_1.epub']);
  const without = planOf(sup, {policy: {supplemental: false}}); assert.deepEqual(chosen(without), ['synthetic_title_1.epub']); assert.equal(without.excluded[0].reason, 'supplemental-excluded');
});
test('duplicates, sizes, history and conflicts are reported; planning is deterministic', () => {
  const md5 = 'f'.repeat(32);
  const list = files([[1, {checksums: {md5}, fileName: 'same.epub'}], [2, {itemId: 'item-1', checksums: {md5}, fileName: 'same-copy.epub'}], [3, {expectedSize: null, fileName: 'n.epub'}],
    [4, {itemTitle: 'Clash A', fileName: 'book.epub'}], [5, {itemTitle: 'Clash B', fileName: 'book.epub'}], [6, {fileName: 'done.epub'}], [7, {fileName: 'changed.epub'}]]);
  const history = new Map([[list[5].fileKey, {signature: L.signature(list[5])}], [list[6].fileKey, {signature: 'md5:' + '0'.repeat(32)}]]);
  const p = L.plan({files: [...list, list[0]], history, paths: pathsFor(list)});
  assert.deepEqual(copy(p.duplicates), [list[0].fileKey]);
  assert.equal(p.excluded.filter(x => x.reason === 'duplicate-content').length, 1);
  const status = Object.fromEntries(p.entries.map(e => [e.file.fileName, e.status]));
  assert.equal(status['done.epub'], 'completed-before'); assert.equal(status['changed.epub'], 'changed-since-download');
  assert.equal(p.summary.unknownSize, 1); assert.equal(p.summary.completedBefore, 1);
  const clash = copy(p.entries.filter(e => e.file.fileName === 'book.epub').map(e => e.target).sort());
  assert.deepEqual(clash, [`${TARGET}/Clash A/book.epub`, `${TARGET}/Clash B/book.epub`]);
  for (const e of p.entries) assert(L.validRelativePath(e.target), e.target);
  const again = L.plan({files: [...list].reverse(), history, paths: pathsFor([...list].reverse())});
  assert.deepEqual(new Map(again.entries.map(e => [e.file.fileKey, e.target])), new Map(p.entries.map(e => [e.file.fileKey, e.target])));
  assert.equal(L.plan({files: list, history, paths: pathsFor(list), policy: {redownload: true}}).entries.find(e => e.file.fileName === 'done.epub').include, true);
  // A file without a valid path is reported, never queued.
  assert.equal(L.plan({files: list.slice(2, 3), paths: new Map()}).excluded[0].reason, 'no-path');
});
test('a naming policy change keeps completion history: nothing is planned again', () => {
  const list = files([[1, {}], [2, {}]]), history = new Map(list.map(f => [f.fileKey, {signature: L.signature(f)}]));
  for (const organization of [{}, {preset: 'reference-compatible'}, {preset: 'compact-dated', layout: 'bundle', fileName: 'compact'}]) {
    const p = L.plan({files: list, history, paths: pathsFor(list, organization)});
    assert.equal(p.summary.files, 0, JSON.stringify(organization)); assert.equal(p.summary.completedBefore, 2);
  }
});

// ------------------------------------------------------------ engine
test('vertical slice: queued file -> fresh link -> native download -> recorded completion, without storing links', async () => {
  const s = setup(); const r = await s.engine.enqueue([entry(file(1))]);
  assert.equal(r.added, 1); assert.ok(r.sessionId); await settle();
  assert.equal(downloadsStarted(s.api), 1);
  const call = copy(s.api.calls[0]); assert.match(call.url, /^https:\/\/dl\.example\/SIGNED-item-1-0-1\?token=SYNTHETIC_SECRET$/u);
  assert.deepEqual({...call, url: undefined}, {op: 'download', url: undefined, filename: `${TARGET}/synthetic_title_1.epub`, conflictAction: 'uniquify', saveAs: false});
  assert.deepEqual(await states(s.engine), {'item-1': 'downloading'});
  await s.engine.changed(s.api.finish(1, 100)); await settle();
  assert.deepEqual(await states(s.engine), {'item-1': 'completed'});
  const h = (await s.engine.historyFor(ACCOUNT, [file(1).fileKey])).get(file(1).fileKey);
  assert.equal(h.evidence, 'browser-reported-complete'); assert.equal(h.sizeCheck, 'matches-expected'); assert.equal(h.checksumVerified, false);
  assert.equal(h.nameDiffers, false); assert.equal(h.intendedName, 'synthetic_title_1.epub'); assert.equal(h.actualName, 'synthetic_title_1.epub');
  const [a] = await s.engine.attempts((await items(s.engine))[0].id);
  assert.equal(a.outcome, 'completed'); assert.equal(a.number, 1); assert.equal(a.downloadId, 1); assert.match(a.urlDigest, /^fnv64:[0-9a-f]{16}$/u);
  noSecrets(s.db);
  const status = JSON.stringify(await s.engine.status()); assert(!status.includes('SYNTHETIC_SECRET') && !status.includes('providerRef') && !status.includes('Users'));
});
test('duplicate queue entries and earlier completions are skipped unless a new copy is requested', async () => {
  const s = setup(); await s.engine.enqueue([entry(file(1)), entry(file(1))]); await settle();
  assert.equal((await s.engine.enqueue([entry(file(1))])).skipped[0].reason, 'already-queued');
  await s.engine.changed(s.api.finish(1)); await settle();
  assert.equal((await s.engine.enqueue([entry(file(1))])).skipped[0].reason, 'completed-before');
  // A re-uploaded file (new checksum) is not covered by the earlier completion.
  assert.equal((await s.engine.enqueue([entry(file(1, {checksums: {md5: 'e'.repeat(32)}}))])).added, 1);
  await settle(); await s.engine.changed(s.api.finish(2)); await settle();
  assert.equal((await s.engine.enqueue([entry(file(1, {checksums: {md5: 'e'.repeat(32)}}))], {newCopy: true})).added, 1);
  for (const bad of [{file: file(2), target: '../escape.epub'}, {file: file(2), target: 'C:/x.epub'}, {file: {...file(2), provider: 'other'}, target: 'a/b.epub'}, {file: {}, target: 'a/b.epub'}]) assert.equal((await s.engine.enqueue([bad])).added, 0);
  await assert.rejects(s.engine.enqueue([entry(file(3)), entry(file(4, {accountId: OTHER}))]), /one account/u);
});
test('completion history is per account: one account’s download never suppresses another’s', async () => {
  const s = setup(); await s.engine.enqueue([entry(file(1))]); await settle(); await s.engine.changed(s.api.finish(1)); await settle();
  s.setAccount(OTHER);
  const r = await s.engine.enqueue([entry(file(1, {accountId: OTHER}))]); assert.equal(r.added, 1, 'same provider file key, other account');
  await settle(); assert.equal(downloadsStarted(s.api), 2);
  assert.equal((await s.engine.historyFor(OTHER, [file(1).fileKey])).size, 0);
  await s.engine.changed(s.api.finish(2)); await settle();
  assert.equal((await s.engine.historyFor(OTHER, [file(1).fileKey])).size, 1); assert.equal((await s.engine.historyFor(ACCOUNT, [file(1).fileKey])).get(file(1).fileKey).downloads, 1);
});
test('concurrency is bounded and the queue drains as downloads finish', async () => {
  const s = setup(); await s.engine.enqueue([1, 2, 3, 4, 5].map(n => entry(file(n)))); await settle();
  assert.equal(downloadsStarted(s.api), 2);
  await s.engine.changed(s.api.finish(1)); await settle(); assert.equal(downloadsStarted(s.api), 3);
  for (const id of [2, 3]) await s.engine.changed(s.api.finish(id)); await settle(); assert.equal(downloadsStarted(s.api), 5);
  for (const id of [4, 5]) await s.engine.changed(s.api.finish(id)); await settle();
  assert.equal((await s.engine.status()).counts.completed, 5);
  assert.deepEqual(copy(s.acquired.map(i => i.file.itemId)), ['item-1', 'item-2', 'item-3', 'item-4', 'item-5']);
});
test('sign-in and account failures pause work instead of retrying unauthenticated requests', async () => {
  for (const code of ['signin', 'account']) {
    const s = setup({results: [{ok: false, code}]}); await s.engine.enqueue([1, 2, 3].map(n => entry(file(n)))); await settle();
    const st = await s.engine.status();
    assert.equal(st.blocked.reason, code); assert.equal(st.counts['needs-signin'], 1); assert.equal(downloadsStarted(s.api), 0, 'a concurrent claim does not start under the account hold');
    await s.engine.pump(); await settle(); assert.equal(s.acquired.length, 2, 'no further link requests while blocked');
    await s.engine.command('resume-all'); await settle(); assert.equal(s.acquired.length, 2, 'schedule controls cannot clear an account hold');
    assert.equal(await s.engine.retryBlock(code, OTHER), false);
    assert.equal(await s.engine.retryBlock(code, ACCOUNT), true);
    await settle();
    assert.equal(downloadsStarted(s.api), 2);
    await s.engine.changed(s.api.finish(1)); await settle(); assert.equal(s.acquired.length, 5);
  }
});
test('a missing Humble tab holds the queue until a provider tab registers', async () => {
  let available = false; const s = setup({results: () => available ? null : {ok: false, code: 'provider-unavailable'}});
  await s.engine.enqueue([entry(file(1))]); await settle();
  assert.equal((await s.engine.status()).blocked.reason, 'provider-unavailable'); assert.equal((await states(s.engine))['item-1'], 'queued');
  available = true; await s.engine.unblock(['provider-unavailable']); await settle();
  assert.equal((await states(s.engine))['item-1'], 'downloading');
});
test('a provider hold cannot repeat without limit for one file', async () => {
  const s = setup({settings: {maxHolds: 3}, results: () => ({ok: false, code: 'provider-unavailable'})});
  await s.engine.enqueue([entry(file(1))]); await settle();
  for (let n = 0; n < 10; n++) { await s.engine.unblock(['provider-unavailable']); await settle(); }
  assert.equal(s.acquired.length, 4); assert.equal((await states(s.engine))['item-1'], 'failed');
});
// item-1's link is refused (a provider-wide hold); item-2's link, requested beside it, arrives once the
// hold has begun and cannot be used.
const stored = async (db, n) => (await db.tx(['queue'], 'readonly', t => t.query('queue', {}))).find(i => i.fileKey === file(n).fileKey);
const heldBeside = (code = 'incompatible') => async item => {
  if (item.file.itemId === 'item-1') return {ok: false, code};
  await settle(5); return null;
};
test('a link that another file’s provider-wide hold prevents using does not use up the file’s attempts', async () => {
  const s = setup({settings: {concurrency: 2}, results: heldBeside()});
  await s.engine.enqueue([1, 2].map(n => entry(file(n)))); await settle();
  for (let n = 0; n < 6; n++) { await s.engine.retryBlock('incompatible', ACCOUNT); await settle(); }
  let it = await stored(s.db, 2);
  assert.equal(it.state, 'queued', 'still waiting, not failed after more rounds than its attempts');
  assert.equal(it.signings, 0); assert.equal(it.holds, 7);
  assert.equal((await s.engine.status()).blocked?.reason, 'incompatible');
  // Once the hold clears, the file downloads normally.
  const s2 = setup({db: s.db, api: s.api, settings: {concurrency: 2}, results: item => item.file.itemId === 'item-1' ? {ok: false, code: 'not-entitled'} : null});
  await s2.engine.retryBlock('incompatible', ACCOUNT); await settle();
  it = (await items(s2.engine)).find(i => i.fileKey === file(2).fileKey);
  assert.equal(it.state, 'downloading'); assert.equal(downloadsStarted(s.api), 1);
});
test('links held beside another file stay bounded by the hold limit, and a cooldown counts the same way', async () => {
  const s = setup({settings: {concurrency: 2, maxHolds: 3}, results: heldBeside()});
  await s.engine.enqueue([1, 2].map(n => entry(file(n)))); await settle();
  for (let n = 0; n < 10; n++) { await s.engine.retryBlock('incompatible', ACCOUNT); await settle(); }
  const it = (await items(s.engine)).find(i => i.fileKey === file(2).fileKey);
  assert.equal(it.state, 'failed'); assert.equal(it.error, 'incompatible');
  assert.ok(s.acquired.filter(i => i.file.itemId === 'item-2').length <= 4, 'no more link requests than the hold limit allows');
  assert.equal(downloadsStarted(s.api), 0);
  // A rate limit on item-1 starts a cooldown while item-2's link is outstanding.
  const r = setup({settings: {concurrency: 2}, results: heldBeside('rate-limited')});
  await r.engine.enqueue([1, 2].map(n => entry(file(n)))); await settle();
  const two = await stored(r.db, 2);
  assert.equal(two.state, 'queued'); assert.equal(two.signings, 0); assert.equal(two.holds, 1);
  assert.equal(downloadsStarted(r.api), 0, 'nothing starts during the cooldown');
});
test('a link that arrives after the work was paused is kept for later without using an attempt', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const s = setup({results: async () => { await gate; return null; }});
  await s.engine.enqueue([entry(file(1))]); await settle();
  await s.engine.command('pause-all'); release(); await settle();
  const it = await stored(s.db, 1);
  assert.equal(it.state, 'queued'); assert.equal(it.signings, 0); assert.equal(it.holds, 0);
  assert.equal(downloadsStarted(s.api), 0);
  s.engine.command('resume-all'); await settle();
  assert.equal((await items(s.engine))[0].state, 'downloading');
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
  const rs = await r.engine.status(); assert(rs.cooldownUntil >= r.clock.t + 600000); assert.equal((await items(r.engine)).find(i => i.state === 'retry-wait')?.fileKey, file(1).fileKey);
  r.clock.t += 60000; await r.engine.pump(); await settle(); assert.equal(r.acquired.length, 2, 'nothing new during the cooldown');
});
test('unexpected link hosts and browser rejections never become downloads', async () => {
  const s = setup({results: [{ok: true, url: 'https://evil.example/file.epub'}, {ok: true, url: 'https://user:pass@dl.example/x'}, {ok: true, url: 'not a url'}]});
  await s.engine.enqueue([1, 2, 3].map(n => entry(file(n)))); await settle();
  assert.equal(downloadsStarted(s.api), 0); assert.deepEqual(Object.values(await states(s.engine)), ['unresolved', 'unresolved', 'unresolved']);
  const b = setup(); b.api.reject = 'filename must not contain illegal characters'; await b.engine.enqueue([entry(file(1))]); await settle();
  const item = (await items(b.engine))[0]; assert.equal(item.state, 'failed'); assert.match(item.error, /^browser-rejected/u);
  assert.equal((await b.engine.attempts(item.id))[0].outcome, 'rejected');
});
test('interrupted downloads resume, re-sign after link failures, and respect browser cancellation and disk errors', async () => {
  const s = setup({settings: {concurrency: 4, backoffMs: [1000, 1000, 1000, 1000]}}); await s.engine.enqueue([1, 2, 3, 4].map(n => entry(file(n)))); await settle();
  // Network loss on a resumable transfer continues the same download: no new initiation.
  await s.engine.changed(s.api.interrupt(1, 'NETWORK_FAILED', true)); await settle();
  s.clock.t += 2000; await s.engine.pump(); await settle();
  assert(s.api.calls.some(c => c.op === 'resume' && c.id === 1)); assert.equal(s.acquired.filter(i => i.file.itemId === 'item-1').length, 1);
  assert.equal((await items(s.engine)).find(i => i.fileKey === file(1).fileKey).initiations, 1);
  // An expired or refused link needs a fresh one: the partial transfer is discarded and a
  // replacement transfer is started (counted).
  await s.engine.changed(s.api.interrupt(2, 'SERVER_FORBIDDEN', true)); await settle();
  s.clock.t += 2000; await s.engine.pump(); await settle();
  assert(s.api.calls.some(c => c.op === 'cancel' && c.id === 2)); assert.equal(s.acquired.filter(i => i.file.itemId === 'item-2').length, 2);
  const two = (await items(s.engine)).find(i => i.fileKey === file(2).fileKey);
  assert.equal(two.state, 'downloading'); assert.equal(two.initiations, 2);
  assert.deepEqual(copy((await s.engine.attempts(two.id)).map(a => [a.number, a.kind, a.outcome])), [[1, 'initial', 'interrupted'], [2, 'replacement', 'started']]);
  await s.engine.changed(s.api.interrupt(3, 'USER_CANCELED')); await settle();
  assert.equal((await states(s.engine))['item-3'], 'cancelled');
  const d = setup(); await d.engine.enqueue([1, 2, 3].map(n => entry(file(n)))); await settle();
  await d.engine.changed(d.api.interrupt(1, 'FILE_NO_SPACE')); await settle();
  const ds = await d.engine.status(); assert.equal(ds.blocked.reason, 'disk-full'); assert.equal((await states(d.engine))['item-1'], 'failed'); assert.equal(d.acquired.length, 2);
});
test('user pause, resume, cancel and retry', async () => {
  const s = setup(); await s.engine.enqueue([1, 2, 3].map(n => entry(file(n)))); await settle();
  const list = await items(s.engine);
  await s.engine.command('pause', [list[0].id]); assert.equal((await states(s.engine))['item-1'], 'paused'); assert(s.api.calls.some(c => c.op === 'pause'));
  s.api.items.get(1).canResume = true; await s.engine.command('resume', [list[0].id]); assert.equal((await states(s.engine))['item-1'], 'downloading');
  await s.engine.command('cancel', [list[2].id]); await settle(); assert.equal((await states(s.engine))['item-3'], 'cancelled');
  await s.engine.command('retry', [list[2].id]); await settle(); assert.notEqual((await states(s.engine))['item-3'], 'cancelled');
  await s.engine.command('pause-all'); assert.equal((await s.engine.status()).paused, true);
  await s.engine.enqueue([entry(file(9))]); await settle(); assert.equal((await states(s.engine))['item-9'], 'queued');
  await s.engine.command('cancel', [list[0].id]); assert.equal((await s.engine.command('pause', [list[0].id])).changed, 0, 'a cancelled file cannot be paused');
});
test('Firefox-style pause (interrupted, USER_CANCELED, paused) is a pause, not a cancellation', async () => {
  const s = setup(); await s.engine.enqueue([entry(file(1))]); await settle();
  const id = (await items(s.engine))[0].id;
  await s.engine.command('pause', [id]);
  Object.assign(s.api.items.get(1), {state: 'interrupted', error: 'USER_CANCELED', paused: true, canResume: true});
  await s.engine.changed({id: 1, state: {previous: 'in_progress', current: 'interrupted'}, error: {current: 'USER_CANCELED'}, paused: {current: true}}); await settle();
  assert.equal((await states(s.engine))['item-1'], 'paused');
  const restarted = s.make(); await restarted.pump(); await settle(); assert.equal((await states(restarted))['item-1'], 'paused');
  await restarted.command('resume', [id]); assert.equal((await states(restarted))['item-1'], 'downloading');
  await restarted.changed(s.api.finish(1)); await settle(); assert.equal((await states(restarted))['item-1'], 'completed');
  const c = setup(); await c.engine.enqueue([entry(file(2))]); await settle();
  await c.engine.changed(c.api.interrupt(1, 'USER_CANCELED')); await settle(); assert.equal((await states(c.engine))['item-2'], 'cancelled');
});
test('reconciliation preserves a file paused before any native transfer', async () => {
  const s = setup();
  await s.engine.command('pause-all');
  await s.engine.enqueue([entry(file(1))]);
  await s.engine.command('pause', [(await items(s.engine))[0].id]);
  const restarted = s.make();
  await restarted.pump();
  assert.equal((await states(restarted))['item-1'], 'paused');
  assert.equal(s.acquired.length, 0);
});
test('a file cancelled while its link is requested is never started', async () => {
  let release; const gate = new Promise(r => { release = r; });
  const s = setup({results: async () => { await gate; return null; }}); await s.engine.enqueue([entry(file(1))]); await settle();
  assert.equal((await states(s.engine))['item-1'], 'signing');
  await s.engine.command('cancel', [(await items(s.engine))[0].id]); release(); await settle();
  assert.equal(downloadsStarted(s.api), 0); assert.equal((await states(s.engine))['item-1'], 'cancelled');
});

// ------------------------------------------------------------ duplicate-download prevention
// Live Chrome on Windows (Phase 2): an EPUB was saved as ".zip" because the server named it so.
test('a completed download whose name the browser changed is complete: never downloaded again', async () => {
  const s = setup(); await s.engine.enqueue([1, 2].map(n => entry(file(n)))); await settle();
  // Chrome's renaming: the server's ".zip" replaces ".epub"; the second also got " (1)".
  for (const [id, to] of [[1, '.zip'], [2, ' (1).zip']]) { const d = s.api.items.get(id); d.filename = d.filename.replace(/\.epub$/u, to); }
  for (const id of [1, 2]) { await s.engine.changed(s.api.finish(id, 100)); await settle(); }
  assert.deepEqual(await states(s.engine), {'item-1': 'completed', 'item-2': 'completed'});
  for (let n = 0; n < 5; n++) { s.clock.t += 600000; await s.engine.pump(); await settle(); }
  assert.equal(downloadsStarted(s.api), 2, 'each file is downloaded exactly once');
  const h = (await s.engine.historyFor(ACCOUNT, [file(1).fileKey])).get(file(1).fileKey);
  assert.equal(h.intendedName, 'synthetic_title_1.epub'); assert.equal(h.actualName, 'synthetic_title_1.zip'); assert.equal(h.nameDiffers, true);
  const view = (await items(s.engine)).find(i => i.fileKey === file(2).fileKey); assert.equal(view.actualName, 'synthetic_title_2 (1).zip'); assert.equal(view.nameDiffers, true);
  assert.equal((await s.engine.presence(ACCOUNT, [file(1).fileKey]))[file(1).fileKey], 'browser-reports-present');
  s.api.items.get(1).exists = false;
  assert.equal((await s.engine.presence(ACCOUNT, [file(1).fileKey]))[file(1).fileKey], 'browser-reports-missing');
});
test('a tracked transfer that disappears is held for review, never restarted', async () => {
  const s = setup(); await s.engine.enqueue([entry(file(1))]); await settle();
  s.api.items.delete(1); // removed from the browser's list: it may have finished
  for (let n = 0; n < 6; n++) { s.clock.t += 600000; await s.engine.pump(); await settle(); }
  const it = (await items(s.engine))[0];
  assert.equal(it.state, 'review'); assert.equal(it.review.reason, 'transfer-not-found'); assert.equal(downloadsStarted(s.api), 1);
  // A person decides: download again (a counted replacement) or confirm the file is there.
  await s.engine.command('review-download-again', [it.id]); await settle();
  assert.equal(downloadsStarted(s.api), 2); assert.equal((await items(s.engine))[0].initiations, 1, 'a new copy starts a fresh count');
  const c = setup(); await c.engine.enqueue([entry(file(2))]); await settle(); c.api.items.delete(1);
  await c.engine.pump(); await settle(); const r = (await items(c.engine))[0];
  await c.engine.command('review-mark-complete', [r.id]); assert.equal((await states(c.engine))['item-2'], 'completed');
  assert.equal((await c.engine.historyFor(ACCOUNT, [file(2).fileKey])).get(file(2).fileKey).evidence, 'user-confirmed');
});
test('restart in the window between starting a transfer and saving its ID: exact evidence decides', async () => {
  const s = setup(); await s.engine.enqueue([1, 2, 3, 4, 5].map(n => entry(file(n)))); await settle();
  await s.engine.changed(s.api.finish(1)); await settle(); // items 2 and 3 are transferring (IDs 2, 3)
  // item-2: the browser started it, the ID was never saved, and it finished meanwhile.
  await edit(s.db, 'item-2', {state: 'starting', downloadId: null}, {downloadId: null, outcome: 'requested'});
  s.api.finish(2, 100);
  // item-3: its link request was in flight; the browser never saw it.
  await edit(s.db, 'item-3', {state: 'signing', downloadId: null}); s.api.items.delete(3);
  const before = downloadsStarted(s.api);
  const restarted = s.make(); await restarted.pump(); await settle();
  const st = await states(restarted);
  assert.equal(st['item-2'], 'completed', 'the transfer is found by its URL digest and adopted, not repeated');
  assert.equal((await restarted.attempts((await items(restarted)).find(i => i.fileKey === file(2).fileKey).id))[0].outcome, 'completed');
  assert.equal(downloadsStarted(s.api) - before, 2, 'item-3 again and item-4: concurrency two');
  assert.equal(s.api.calls.slice(before).filter(c => c.op === 'download' && c.filename.endsWith('synthetic_title_2.epub')).length, 0);
});
test('a lost start with similar-named downloads but no exact evidence is held for review', async () => {
  const s = setup(); await s.engine.enqueue([entry(file(7))]); await settle();
  await edit(s.db, 'item-7', {state: 'starting', downloadId: null}, {downloadId: null, outcome: 'requested'});
  s.api.items.delete(1);
  // This extension's earlier download of a similarly named file (other URL): not exact evidence.
  await s.api.download({url: 'https://dl.example/other', filename: entry(file(7)).target.replace('.epub', ' (1).epub')});
  const again = s.make(); await again.pump(); await settle();
  const item = (await items(again))[0]; assert.equal(item.state, 'review'); assert.equal(item.review.reason, 'ambiguous-start');
  assert.equal(downloadsStarted(s.api), 2, 'nothing new was started');
  // Two transfers with the same URL (both exact) are ambiguous too.
  const t = setup(); await t.engine.enqueue([entry(file(8))]); await settle();
  await edit(t.db, 'item-8', {state: 'starting', downloadId: null}, {downloadId: null, outcome: 'requested'});
  await t.api.download({url: t.api.items.get(1).url, filename: entry(file(8)).target});
  await t.make().pump(); await settle();
  assert.equal((await items(t.engine))[0].review.reason, 'ambiguous-start');
});
test('a lost start that never reached the browser is queued again; the initiation stays counted', async () => {
  const s = setup(); await s.engine.enqueue([entry(file(1))]); await settle();
  await edit(s.db, 'item-1', {state: 'starting', downloadId: null}, {downloadId: null, outcome: 'requested'}); s.api.items.delete(1);
  const r = s.make(); await r.pump(); await settle();
  const it = (await items(r))[0]; assert.equal(it.state, 'downloading'); assert.equal(it.initiations, 2);
  assert.deepEqual(copy((await r.attempts(it.id)).map(a => a.outcome)), ['not-started', 'started']);
});
test('only this extension’s download is adopted, trusted or reported present; renumbered IDs are found again or reviewed', async () => {
  const s = setup(); await s.engine.enqueue([1, 2].map(n => entry(file(n)))); await settle();
  // A restart before item 1's ID was saved, and its transfer gone: the only same-named downloads
  // belong to the user and to another extension. Neither is adopted.
  await edit(s.db, 'item-1', {state: 'starting', downloadId: null}, {downloadId: null, outcome: 'requested'}); s.api.items.delete(1);
  const userCopy = s.api.foreign(entry(file(1)).target), otherExtension = s.api.foreign(entry(file(1)).target, {byExtensionId: 'another-extension'});
  const restarted = s.make(); await restarted.pump(); await settle();
  assert.equal((await states(restarted))['item-1'], 'downloading'); assert.equal(s.acquired.filter(i => i.file.itemId === 'item-1').length, 2, 'a fresh transfer, not someone else’s download');
  for (const id of [userCopy, otherExtension]) s.api.finish(id, 100);
  // Firefox may renumber downloads after a browser restart: item 2's ID now names an unrelated
  // download, and item 2's real transfer moved to another ID. It is found again by its URL digest.
  const id2 = await browserIdOf(s.db, 'item-2'), real = s.api.items.get(id2);
  s.api.items.set(id2, {...real, url: 'https://elsewhere.example/holiday', filename: 'C:\\Users\\tester\\Downloads\\holiday.jpg', byExtensionId: undefined});
  s.api.items.set(99, {...real, id: 99});
  await restarted.changed(s.api.finish(id2, 5)); await settle();
  assert.equal(await browserIdOf(s.db, 'item-2'), 99, 'followed to its new ID');
  await restarted.changed(s.api.finish(99, 100)); await settle();
  assert.equal((await states(restarted))['item-2'], 'completed'); assert.equal(s.acquired.filter(i => i.file.itemId === 'item-2').length, 1);
});
test('retry and transfer limits survive restarts, reloads and permission changes', async () => {
  const s = setup({settings: {maxInitiations: 3, backoffMs: [1000]}}); await s.engine.enqueue([entry(file(1))]); await settle();
  for (let n = 0; n < 5; n++) {
    const id = await browserIdOf(s.db, 'item-1'); if (id === null || id === undefined) break;
    await s.engine.changed(s.api.interrupt(id, 'SERVER_FORBIDDEN')); await settle();
    // A restart, an extension reload and a permission removal in between change nothing.
    const e = s.make(null); e.setDownloads(s.api); s.clock.t += 2000; await e.pump(); await settle();
  }
  assert.equal(downloadsStarted(s.api), 3, 'three transfers in all'); assert.equal((await states(s.engine))['item-1'], 'failed');
});
test('the circuit breaker stops new transfers after repeated anomalies and resumes only when reset', async () => {
  const s = setup({settings: {concurrency: 1, breakerEvents: 3, backoffMs: [1000]}}); await s.engine.enqueue([1, 2, 3, 4, 5, 6].map(n => entry(file(n)))); await settle();
  // Every transfer is refused by the server (link failures): each file gets a replacement transfer.
  for (let n = 0; n < 12; n++) {
    const running = (await items(s.engine)).find(i => i.state === 'downloading');
    if (running) { await s.engine.changed(s.api.interrupt(await browserIdOf(s.db, running.fileKey.split(':')[1]), 'SERVER_FORBIDDEN')); await settle(); }
    s.clock.t += 2000; await s.engine.pump(); await settle();
  }
  const st = await s.engine.status(); assert.equal(st.safetyStop.reason, 'repeated-anomalies');
  const started = downloadsStarted(s.api); assert(started <= 5, String(started));
  for (let n = 0; n < 3; n++) { s.clock.t += 60000; await s.engine.pump(); await settle(); }
  assert.equal(downloadsStarted(s.api), started, 'nothing new while stopped');
  await s.engine.command('reset-safety-stop'); await settle(); assert(downloadsStarted(s.api) > started, 'work continues after an explicit reset');
});
test('thousands of distinct first transfers never trip the circuit breaker', async () => {
  const s = setup({settings: {concurrency: 50}}); await s.engine.enqueue(Array.from({length: 1500}, (_, n) => entry(file(n + 1)))); await settle(200);
  for (let round = 0; round < 40; round++) {
    for (const d of [...s.api.items.values()].filter(x => x.state === 'in_progress')) await s.engine.changed(s.api.finish(d.id));
    await settle(50); if ((await s.engine.status()).counts.completed === 1500) break;
  }
  const st = await s.engine.status(); assert.equal(st.counts.completed, 1500); assert.equal(st.safetyStop, null); assert.equal(downloadsStarted(s.api), 1500);
});
test('a session never initiates far more transfers than its confirmed plan', async () => {
  // With per-file limits raised out of the way, the plan allowance still stops the session.
  const s = setup({settings: {maxInitiations: 50, breakerEvents: 1000, breakerMinMargin: 2, backoffMs: [1000]}}); await s.engine.enqueue([entry(file(1))]); await settle();
  for (let n = 0; n < 10; n++) { const id = await browserIdOf(s.db, 'item-1'); if (id !== null && id !== undefined) { await s.engine.changed(s.api.interrupt(id, 'SERVER_FORBIDDEN')); await settle(); } s.clock.t += 2000; await s.engine.pump(); await settle(); }
  assert.equal(downloadsStarted(s.api), 3, 'one planned file plus a margin of two'); assert.equal((await s.engine.status()).safetyStop.reason, 'plan-exceeded');
});
test('duplicate and late browser events change nothing', async () => {
  const s = setup(); await s.engine.enqueue([entry(file(1))]); await settle();
  const done = s.api.finish(1, 100);
  await Promise.all([s.engine.changed(done), s.engine.changed(done)]); await settle();
  await s.engine.changed({id: 1, state: {current: 'interrupted'}, error: {current: 'NETWORK_FAILED'}}); await settle();
  assert.equal((await states(s.engine))['item-1'], 'completed'); assert.equal((await s.engine.historyFor(ACCOUNT, [file(1).fileKey])).get(file(1).fileKey).downloads, 1);
  await s.engine.changed({id: 12345, state: {current: 'complete'}}); assert.equal(downloadsStarted(s.api), 1);
});
test('a storage failure while recording a transfer’s intent starts nothing; the entry recovers', async () => {
  const s = setup(); let failed = false;
  s.db.failNextPut(store => { if (store !== 'attempts') return false; failed = true; return true; });
  await s.engine.enqueue([entry(file(1))]); await settle();
  assert(failed, 'the attempt write failed once');
  const it = (await items(s.engine))[0];
  // The failed write left no attempt and no browser call; the retry recorded its intent first.
  assert.equal(downloadsStarted(s.api), 1); assert.equal(it.initiations, 1); assert.equal(it.signings, 2);
  assert.deepEqual(copy((await s.engine.attempts(it.id)).map(x => x.outcome)), ['started']);
});
test('restart holds a size mismatch for review and reconciles a failed transfer', async () => {
  const s = setup(); await s.engine.enqueue([1, 2, 3].map(n => entry(file(n)))); await settle();
  s.api.finish(1, 90); s.api.interrupt(2, 'FILE_BLOCKED');
  const restarted = s.make(); await restarted.pump(); await settle();
  const st = await states(restarted);
  assert.equal(st['item-1'], 'review');
  const selected = L.normalizeFile(file(1)), key = selected.fileKey;
  assert.equal((await restarted.historyFor(ACCOUNT, [key])).has(key), false);
  const held = (await items(restarted)).find(i => i.fileKey === key);
  assert.equal(held.review.reason, 'size-mismatch');
  const [attempt] = await restarted.attempts(held.id);
  assert.equal(attempt.outcome, 'size-mismatch');
  assert.equal(attempt.bytes, 90);
  const starts = downloadsStarted(s.api);
  await restarted.pump(); await settle();
  assert.equal(downloadsStarted(s.api), starts);
  await restarted.command('review-mark-complete', [held.id]);
  const confirmed = (await restarted.historyFor(ACCOUNT, [key])).get(key);
  assert.equal(confirmed.evidence, 'user-confirmed');
  assert.equal(confirmed.sizeCheck, 'differs-from-expected');
  assert.equal(confirmed.bytes, 90);
  assert.equal(confirmed.checksumVerified, false);
  const reopened = s.make();
  await reopened.pump();
  const plan = L.plan({files: [selected], paths: new Map([[key, entry(selected).target]]), history: await reopened.historyFor(ACCOUNT, [key])});
  assert.equal(plan.entries[0].status, 'completed-before');
  assert.equal(plan.summary.files, 0, 'ordinary planning does not offer a new transfer after explicit acceptance');
  assert.equal(downloadsStarted(s.api), starts);
  assert.equal(st['item-2'], 'failed');
});

test('a mismatched additional copy leaves the earlier valid history intact and triggers no retry', async () => {
  const s = setup(), f = file(1);
  await s.engine.enqueue([entry(f)]); await settle();
  await s.engine.changed(s.api.finish(1, f.expectedSize)); await settle();
  const before = (await s.engine.historyFor(ACCOUNT, [f.fileKey])).get(f.fileKey);
  await s.engine.enqueue([entry(f)], {newCopy:true}); await settle();
  await s.engine.changed(s.api.finish(2, f.expectedSize + 1)); await settle();
  assert.deepEqual((await s.engine.historyFor(ACCOUNT, [f.fileKey])).get(f.fileKey), before);
  assert((await items(s.engine)).some(row => row.review?.reason === 'size-mismatch'));
  assert.equal(downloadsStarted(s.api), 2);
});

test('transfer bytes alone do not establish a saved-size mismatch', async () => {
  const s = setup(), f = file(1);
  await s.engine.enqueue([entry(f)]); await settle();
  const done = s.api.finish(1, f.expectedSize - 1);
  s.api.items.get(1).fileSize = -1;
  await s.engine.changed(done); await settle();
  assert.equal((await states(s.engine))['item-1'], 'completed');
  assert.equal((await s.engine.historyFor(ACCOUNT, [f.fileKey])).get(f.fileKey).sizeCheck, 'unknown');
});

// ------------------------------------------------------------ pending work and accounts
test('pending work is reviewed per session; a new plan never releases a held one', async () => {
  const s = setup(); const first = await s.engine.enqueue([1, 2, 3].map(n => entry(file(n))));
  await settle(); await s.engine.sessionCommand('hold', first.sessionId); await settle();
  await s.engine.changed(s.api.finish(1)); await s.engine.changed(s.api.finish(2)); await settle();
  assert.equal(downloadsStarted(s.api), 2, 'a held session starts nothing new');
  const second = await s.engine.enqueue([entry(file(9))]); await settle();
  assert.notEqual(second.sessionId, first.sessionId); assert.equal(downloadsStarted(s.api), 3, 'only the new plan runs');
  await s.engine.command('resume-all'); await settle(); assert.equal(downloadsStarted(s.api), 3, 'resume-all does not release a held session');
  const list = await s.engine.sessions(ACCOUNT);
  assert.deepEqual(copy(list.map(x => [x.status, x.open]).sort()), [['active', 1], ['held', 1]]);
  await s.engine.sessionCommand('release', first.sessionId); await settle(); assert.equal(downloadsStarted(s.api), 4);
  const third = await s.engine.enqueue([entry(file(20)), entry(file(21))]); await s.engine.sessionCommand('cancel', third.sessionId); await settle();
  assert.equal((await s.engine.sessions(ACCOUNT)).find(x => x.id === third.sessionId).status, 'closed');
});
test('switching accounts holds the other account’s work; switching back does not silently release it', async () => {
  const s = setup(); s.setAccount(OTHER); const r = await s.engine.enqueue([entry(file(1))]); await settle();
  assert.equal(s.acquired.length, 0);
  assert.deepEqual(copy((await s.engine.sessions(ACCOUNT)).map(x => [x.status, x.held?.reason])), [['held', 'account-changed']]);
  s.setAccount(null); await s.engine.pump(); await settle(); assert.equal(s.acquired.length, 0);
  s.setAccount(ACCOUNT); await s.engine.pump(); await settle(); assert.equal(s.acquired.length, 0, 'held until released');
  await s.engine.sessionCommand('release', r.sessionId); await settle(); assert.equal(s.acquired.length, 1);
});
test('without the downloads permission nothing starts; granting it later continues the queue', async () => {
  const s = setup(); const off = s.make(null); await off.enqueue([entry(file(1))]); await settle();
  assert.equal(s.acquired.length, 0); assert.equal((await off.status()).enabled, false);
  off.setDownloads(s.api); await off.reconcile(); await settle(); assert.equal(downloadsStarted(s.api), 1);
  off.setDownloads(null); await off.changed(s.api.finish(1)); await settle(); assert.equal((await states(off))['item-1'], 'downloading', 'events are ignored while revoked');
  off.setDownloads(s.api); await off.reconcile(); await settle(); assert.equal((await states(off))['item-1'], 'completed', 'and reconciled when granted again');
});
test('a missed completion event is picked up by the next scheduled pump', async () => {
  const s = setup(); await s.engine.enqueue([entry(file(1))]); await settle();
  s.api.finish(1, 100);
  await s.engine.pump(); await settle();
  assert.equal((await states(s.engine))['item-1'], 'completed');
});
test('state transitions are explicit', () => {
  for (const [from, list] of Object.entries(L.TRANSITIONS)) { assert(L.STATES.includes(from)); for (const to of list) assert(L.STATES.includes(to), to); }
  assert.deepEqual(copy(L.TRANSITIONS.completed), []); assert.deepEqual(copy(L.TRANSITIONS.review), ['queued', 'completed', 'cancelled']);
});

// ------------------------------------------------------------ negative controls
// Each critical safeguard is removed from a copy of the engine source; the scenario that the
// safeguard protects must then fail. This proves the tests above would catch its removal.
// without([[from, to], ...]) or without(from, to): an engine with each snippet replaced; every
// snippet must be present exactly once, so a refactoring cannot silently empty a control.
function without(...args) {
  const pairs = Array.isArray(args[0]) ? args[0] : [[args[0], args[1]]];
  let source = fs.readFileSync(new URL('../download-core.js', import.meta.url), 'utf8');
  for (const [from, to] of pairs) {
    assert.equal(source.split(from).length, 2, 'the safeguard to remove is present exactly once: ' + from.slice(0, 60));
    source = source.replace(from, () => to);
  }
  return load(['download-store.js', 'download-paths.js'], {}, {'download-core.js': source}).LibraryDownloads;
}
async function vanishing(engineLib) {
  const s = setup({engineLib, settings: {breakerEvents: 1000}}); await s.engine.enqueue([entry(file(1))]); await settle();
  for (let n = 0; n < 6; n++) { const id = await browserIdOf(s.db, 'item-1'); if (Number.isInteger(id)) s.api.items.delete(id); s.clock.t += 600000; await s.engine.pump(); await settle(); }
  return downloadsStarted(s.api);
}
test('negative control: restarting lost transfers instead of reviewing them repeats downloads', async () => {
  assert.equal(await vanishing(L), 1);
  const broken = without("review(it, free.length > 1 ? 'ambiguous-transfer' : 'transfer-not-found'); await t.put('queue', it);", "move(it, 'retry-wait', { error: 'lost', nextAttemptAt: now() }); await t.put('queue', it);");
  assert(await vanishing(broken) > 1, 'the review safeguard is what prevents the repeat');
});
async function renamed(engineLib) {
  const s = setup({engineLib}); await s.engine.enqueue([entry(file(1))]); await settle();
  const d = s.api.items.get(1); d.filename = 'C:\\Users\\tester\\Downloads\\Humble Library\\Books\\Other\\renamed-by-server.zip';
  await s.engine.changed(s.api.finish(1)); await settle();
  for (let n = 0; n < 4; n++) { s.clock.t += 600000; await s.engine.pump(); await settle(); }
  return {started: downloadsStarted(s.api), state: (await states(s.engine))['item-1']};
}
test('negative control: identifying transfers by name instead of URL digest loses renamed downloads', async () => {
  assert.deepEqual(await renamed(L), {started: 1, state: 'completed'});
  // The digest is used when following a transfer and when finding it again: both are removed.
  const broken = without([["if (a?.urlDigest && typeof d.url === 'string' && d.url) return urlDigest(d.url) === a.urlDigest;", ''],
    ["const exact = a?.urlDigest ? mine.filter(d => typeof d.url === 'string' && urlDigest(d.url) === a.urlDigest) : [];", 'const exact = [];']]);
  assert.notEqual((await renamed(broken)).state, 'completed', 'the digest is what recognizes a fully renamed download');
});
async function forbidden(engineLib, settings) {
  const s = setup({engineLib, settings: {backoffMs: [1000], ...settings}}); await s.engine.enqueue([entry(file(1))]); await settle();
  for (let n = 0; n < 12; n++) { const id = await browserIdOf(s.db, 'item-1'); if (Number.isInteger(id)) { await s.engine.changed(s.api.interrupt(id, 'SERVER_FORBIDDEN')); await settle(); } s.clock.t += 2000; await s.engine.pump(); await settle(); }
  return downloadsStarted(s.api);
}
test('negative control: without the per-file transfer limit a refused file is transferred again and again', async () => {
  assert.equal(await forbidden(L, {breakerEvents: 1000, breakerMinMargin: 1000}), 3);
  // Both places that enforce the limit are removed: before a transfer starts, and after it fails.
  // Line endings follow the checkout (CRLF on Windows with autocrlf); the checks below are written with LF.
  const source = fs.readFileSync(new URL('../download-core.js', import.meta.url), 'utf8').replace(/\r\n/gu, '\n');
  const checks = ["if (it.initiations >= config.maxInitiations) { move(it, 'failed', { error: 'transfer-limit' }); await t.put('queue', it); return null; }",
    "if (!resumable && it.initiations >= config.maxInitiations) move(it, 'failed', { error: code });\n      else move("];
  for (const c of checks) assert.equal(source.split(c).length, 2, c.slice(0, 60));
  const unlimited = load(['download-store.js', 'download-paths.js'], {}, {'download-core.js': source.replace(checks[0], '').replace(checks[1], "if (false) move(it, 'failed', { error: code });\n      else move(")}).LibraryDownloads;
  assert(await forbidden(unlimited, {breakerEvents: 1000, breakerMinMargin: 1000, maxAttempts: 1000}) > 3);
});
test('negative control: without the circuit breaker and plan allowance, replacement transfers continue', async () => {
  // Per-file limits are raised; only the breaker remains. It trips at the fourth replacement: one
  // initial transfer and four replacements.
  const limits = {maxInitiations: 1000, maxAttempts: 1000, breakerEvents: 4, breakerMinMargin: 1000};
  assert.equal(await forbidden(L, limits), 5);
  // The breaker is checked when work is claimed and again before a transfer starts: both are removed.
  const noBreaker = without([["if (m.blocked || m.cooldownUntil > t0 || !active || b.tripped)", 'if (m.blocked || m.cooldownUntil > t0 || !active)'],
    ["if (b.tripped) { move(it, 'queued', { error: 'safety-stop' }); await t.put('queue', it); return null; }", '']]);
  assert(await forbidden(noBreaker, limits) > 5);
  // With the breaker removed, the plan allowance alone still stops the session.
  assert.equal(await forbidden(noBreaker, {...limits, breakerMinMargin: 3}), 4);
  const neither = without([["if (m.blocked || m.cooldownUntil > t0 || !active || b.tripped)", 'if (m.blocked || m.cooldownUntil > t0 || !active)'],
    ["if (b.tripped) { move(it, 'queued', { error: 'safety-stop' }); await t.put('queue', it); return null; }", ''],
    ['if (session.initiations >= allowance)', 'if (false)']]);
  assert(await forbidden(neither, {...limits, breakerMinMargin: 3}) > 4);
});

// ------------------------------------------------------------ scale
test('large synthetic library: planning and single-entry updates stay bounded', async () => {
  const many = [];
  for (let p = 0; p < 3000; p++) for (let i = 0; i < 4; i++) for (const [fmt, ext] of [['epub', 'epub'], ['pdf', 'pdf'], ['mobi', 'mobi']]) {
    const n = p * 10 + i;
    many.push(L.normalizeFile(file(n, {fileKey: `humble:i${n}:${fmt}`, purchaseId: `purchase-${p}`, purchaseTitle: `Bundle ${p}`, itemId: `i${n}`, itemTitle: `Title ${n}`, format: fmt, fileName: `title_${n}.${ext}`, checksums: {md5: (n * 3 + ext.length).toString(16).padStart(32, '0')}})));
  }
  const paths = pathsFor(many);
  const start = performance.now(), p = L.plan({files: many, paths}), planMs = performance.now() - start;
  assert.equal(many.length, 36000); assert.equal(p.summary.files, 12000);
  const s = setup(); s.engine.setDownloads(null);
  const t0 = performance.now(); await s.engine.enqueue(p.entries.slice(0, 10000).map(e => ({file: e.file, target: e.target}))); const enqueueMs = performance.now() - t0;
  const one = (await s.engine.status({limit: 1})).items[0].id, before = {...s.db.stats};
  const t1 = performance.now(); await s.engine.command('pause', [one]); const transitionMs = performance.now() - t1;
  const written = s.db.stats.bytesWritten - before.bytesWritten, puts = s.db.stats.puts - before.puts;
  console.log(`# 36,000 files planned in ${planMs.toFixed(0)} ms; 10,000 queued in ${enqueueMs.toFixed(0)} ms (memory store); one state change wrote ${puts} record(s), ${(written / 1024).toFixed(1)} KiB`);
  assert(planMs < 5000, 'planning stays interactive'); assert(written < 20 * 1024, `one state change writes under 20 KiB (${written})`); assert(puts <= 2);
});
test('release source keeps test-only hooks inert', () => {
  const humble = fs.readFileSync(new URL('../download-humble.js', import.meta.url), 'utf8');
  assert.equal(humble.split('const TEST_ORIGINS = Object.freeze([]);').length, 2);
});
