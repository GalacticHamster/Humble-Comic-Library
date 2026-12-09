// Approximate folder dates from the packaged campaign index: matching, precedence after purchase-date
// evidence, stable folders, the index builder's extraction and merge, and the packaged index's shape.
// Synthetic data only (the packaged index is checked for shape and content type, not for dates).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {load, copy, ACCOUNT} from './download-fixture.mjs';
import {extract, titleBundle} from '../scripts/campaign-index/extract.mjs';
import {merge, render} from '../scripts/campaign-index/merge.mjs';

const index = rows => ({format: 1, builtAt: '2026-12-01', observed: {all: [], live: []}, campaigns: rows});
const row = (name, start, {aliases = [], machine = null, end = start, precision = 'w', category = 'books'} = {}) => [name, aliases, machine, start, end, category, precision];
const C = load(['campaign-dates.js']).HumbleCampaignDates;
const look = (rows, title, opts = {}) => copy(C.lookup(title, {index: index(rows), ...opts}));

test('a bundle name with exactly one campaign is dated with the campaign start; case, punctuation and "&" are ignored', () => {
  const rows = [row('Humble Comics Bundle: Hellboy & Friends', '2019-05-01', {end: '2019-05-22'}), row('Humble Book Bundle: Python', '2020-01-01')];
  assert.deepEqual(look(rows, 'Humble Comics Bundle: Hellboy and Friends'), {status: 'dated', date: '2019-05-01', end: '2019-05-22', name: 'Humble Comics Bundle: Hellboy & Friends', precision: 'window', match: 'name'});
  assert.equal(look(rows, 'HUMBLE COMICS BUNDLE – HELLBOY & FRIENDS').date, '2019-05-01');
  assert.equal(look(rows, 'Humble Comics Bundle: Hellboy').status, 'none', 'a shorter name is another bundle');
  assert.equal(look(rows, 'Humble Comics Bundle: Hellboy & Friends 2').status, 'none', 'a numbered name is another bundle');
  // Another listed name of the same campaign.
  assert.equal(look([row('Python by No Starch', '2023-05-01', {aliases: ['Humble Tech Book Bundle: Python by No Starch']})], 'Humble Tech Book Bundle: Python by No Starch').date, '2023-05-01');
});
test('the distinctive part of a name matches only when it is long enough and belongs to one campaign', () => {
  const rows = [row('Humble Book Bundle: Ghostbusters Forever presented by IDW', '2016-06-01'), row('Humble Comics Bundle: Python', '2021-01-01'), row('Humble Book Bundle: Python by No Starch', '2022-01-01')];
  assert.deepEqual([look(rows, 'Humble Comics Bundle: Ghostbusters Forever').date, look(rows, 'Humble Comics Bundle: Ghostbusters Forever').match], ['2016-06-01', 'core']);
  assert.equal(look(rows, 'Humble Software Bundle: Python presented by Someone').status, 'none', 'a one-word distinctive part is never used');
  // A plain "by ..." is part of the name: a different "by" is a different bundle.
  const sf = [row('Humble Book Bundle: Science Fiction by Start', '2019-06-05')];
  assert.equal(look(sf, 'Humble Book Bundle: Science Fiction by REAL Scientists').status, 'none');
  assert.equal(look(sf, 'Science Fiction by Start').date, '2019-06-05', 'the prefix alone may differ');
  assert.equal(look([row('Humble Book Bundle: Creating Comics, Manga, & Animation', '2021-11-23')], 'Humble Book Bundle: Creating Comics, Manga, & Animation by Quarto').status, 'none');
});
test('a name used by several campaigns (a rerun) stays undated, and a campaign seen in two forms counts once', () => {
  assert.deepEqual(look([row('Humble Comics Bundle: Star Trek', '2015-03-01'), row('Humble Comics Bundle: Star Trek', '2019-08-01')], 'Humble Comics Bundle: Star Trek'), {status: 'ambiguous', count: 2});
  // The same campaign as a stated window and as a title sighting a few days later.
  const one = look([row('Humble eBook Bundle 4', '2014-05-28', {end: '2014-06-11'}), row('Humble eBook Bundle 4', '2014-06-02', {precision: 's'})], 'Humble eBook Bundle 4');
  assert.deepEqual([one.status, one.date, one.precision], ['dated', '2014-05-28', 'window']);
  // Distinctive parts shared by two campaigns.
  assert.equal(look([row('Humble Book Bundle: Ghostbusters Forever', '2016-06-01'), row('Humble Comics Bundle: Ghostbusters Forever presented by IDW', '2020-06-01')], 'Humble RPG Bundle: Ghostbusters Forever').status, 'ambiguous');
});
test('a campaign that started after the purchase was first found is not its campaign, and a full-name match is never replaced by a weaker one', () => {
  const rows = [row('Humble Book Bundle: Ghostbusters Forever', '2026-12-01'), row('Humble Comics Bundle: Ghostbusters Forever', '2016-06-01')];
  assert.equal(look(rows, 'Humble Book Bundle: Ghostbusters Forever', {notAfter: '2026-11-01T00:00:00.000Z'}).status, 'none');
  assert.equal(look(rows, 'Humble Book Bundle: Ghostbusters Forever', {notAfter: '2026-12-05T00:00:00.000Z'}).date, '2026-12-01');
  assert.equal(look([], 'Anything').status, 'none');
  assert.equal(C.lookup('Anything', {index: null}).status, 'none');
});

// ------------------------------------------------------------ purchase dates for organization
const SCOPE = {principalId: 'principal-A', userId: 'hub-A'};
const ob = (nativeId, title, parentId, parentTitle) => ({scope: SCOPE, namespace: 'download_drm_free', nativeId, title, parentId, parentTitle, source: 'authenticated-humble-library',
  observedAt: '2026-11-01T00:00:00.000Z', firstObservedAt: '2026-11-01T00:00:00.000Z', delivery: {platforms: ['ebook'], formats: ['cbz']},
  eligibility: {expired: false, preOrdered: false, outOfStock: false, redeemable: true, directRedeem: false, parentPreOrder: false, revoked: null, temporaryAccess: null, giftStatus: 'unassigned', parentType: 'bundle', integration: 'none', redemptionGroups: 'none',
    unavailableBefore: {state: 'none', value: null}, unavailableAfter: {state: 'none', value: null}, redeemedAt: {state: 'none', value: null}}});
const titles = ['Issue 1', 'Issue 2', 'Issue 3', 'Issue 4'];
const order = (key, bundle, at) => ({items: titles.map(title => ({title, kind: 'comic', source: 'humble', purchaseKey: key, sourceBundle: bundle, purchasedAt: at})), summary: {purchaseKey: key, sourceBundle: bundle, purchasedAt: at, itemCount: titles.length}});
const state = (natives, orders = []) => ({humbleAccountId: ACCOUNT, historicalLibraryItems: [], mediaTypeOverrides: {}, libraryItems: orders.flatMap(o => o.items), purchaseSummaries: orders.map(o => o.summary),
  libraryEntitlements: {version: 1, scopes: [{...SCOPE, localAccountId: ACCOUNT, profileLabel: '', lastScan: null, sync: null, observations: natives.flatMap(([parentId, name]) => titles.map((t, i) => ob(parentId + '-' + i, t, parentId, name)))}]}});
const FILES = ['library-entitlements.js', 'library-browser.js', 'download-paths.js', 'download-core.js', 'campaign-dates.js', 'download-humble.js'];
const withIndex = (rows, sources = {}) => load(FILES.filter(f => !(f in sources)), {}, {'campaign-index.js': `globalThis.HumbleCampaignIndex = ${JSON.stringify(index(rows))};`, ...sources});
const datesOf = inv => Object.fromEntries(inv.purchases.map(p => [p.purchaseId, [p.purchasedAt, p.folderDate, p.dateSource]]));
const CAMPAIGNS = [row('Humble Comics Bundle: Astro City', '2019-05-01'), row('Humble Comics Bundle: Hellboy Omnibus', '2018-02-01'), row('Valiant Free Issues', '2015-01-01'), row('Valiant Free Issues', '2017-01-01')];

test('a purchase without purchase-date evidence gets the campaign start as a folder date only, never a purchase date', () => {
  const H = withIndex(CAMPAIGNS).HumbleDownloads, P = withIndex(CAMPAIGNS).LibraryDownloadPaths;
  const inv = H.inventory(state([['n1', 'Humble Comics Bundle: Hellboy Omnibus'], ['n2', 'Valiant Free Issues'], ['n3', 'Unknown Bundle']]));
  assert.deepEqual(copy(datesOf(inv)), {n1: [null, '2018-02-01T00:00:00.000Z', 'campaign-date'], n2: [null, null, null], n3: [null, null, null]});
  assert.equal(H.VERIFIED_DATE.has('campaign-date'), false);
  assert.equal(P.bundleFolder({...inv.purchases[0], purchasedAt: inv.purchases[0].folderDate}, P.normalizeOrganization({preset: 'reference-compatible'})), '180201_HellboyOmnibus');
  // Link signing and metadata reads skip dates altogether.
  assert.deepEqual(copy(datesOf(H.inventory(state([['n1', 'Humble Comics Bundle: Hellboy Omnibus']]), {dates: false}))), {n1: [null, null, null]});
});
test('purchase-date evidence always comes first: a historical order dates the purchase, not its campaign', () => {
  const H = withIndex(CAMPAIGNS).HumbleDownloads;
  const inv = H.inventory(state([['n1', 'Humble Comics Bundle: Astro City'], ['n2', 'Humble Comics Bundle: Hellboy Omnibus']], [order('O1', 'Humble Comics Bundle: Astro City', '2019-05-09T14:00:00.000Z')]));
  assert.deepEqual(copy(datesOf(inv)), {n1: ['2019-05-09T14:00:00.000Z', '2019-05-09T14:00:00.000Z', 'historical-order'], n2: [null, '2018-02-01T00:00:00.000Z', 'campaign-date']});
  // Without a packaged index nothing changes.
  const none = load(FILES.filter(f => f !== 'campaign-dates.js')).HumbleDownloads;
  assert.deepEqual(copy(datesOf(none.inventory(state([['n2', 'Humble Comics Bundle: Hellboy Omnibus']])))), {n2: [null, null, null]});
});
test('negative control: letting campaign dates replace evidence would overwrite a historical order date', () => {
  const s = fs.readFileSync(new URL('../download-humble.js', import.meta.url), 'utf8'), from = 'if (!r?.parentId || base.has(r.parentId)) continue;';
  assert.equal(s.split(from).length, 2);
  const H = withIndex(CAMPAIGNS, {'download-humble.js': s.replace(from, 'if (!r?.parentId) continue;')}).HumbleDownloads;
  const inv = H.inventory(state([['n1', 'Humble Comics Bundle: Astro City']], [order('O1', 'Humble Comics Bundle: Astro City', '2019-05-09T14:00:00.000Z')]));
  assert.notDeepEqual(copy(datesOf(inv)).n1, ['2019-05-09T14:00:00.000Z', '2019-05-09T14:00:00.000Z', 'historical-order']);
});

// ------------------------------------------------------------ index builder (synthetic pages)
const json = data => `<html><head><title>Books</title></head><body><script id="landingPage-json-data" type="application/json">${JSON.stringify(data)}</script></body></html>`;
test('the builder reads all-bundle JSON pages, 2015-2018 models and 2014 countdowns, and keeps only campaign facts', () => {
  const tile = (n, m, s, e, stamp) => ({tile_name: n, human_name: n + ' (long)', machine_name: m, 'start_date|datetime': s, 'end_date|datetime': e, tile_stamp: stamp, detailed_marketing_blurb: 'Long text', tile_logo: 'https://img/x.png'});
  const page = json({data: {mosaic: [{products: [tile('Humble Book Bundle: A Shelf', 'ashelf_bookbundle', '2023-05-01T18:00:00', '2023-05-22T18:00:00', 'books'), tile('Game Pack', 'gp_bundle', '2023-05-03T18:00:00', '2023-05-17T18:00:00', 'games')]}]}});
  const r = extract(page, '20230510120000');
  assert.equal(r.mode, 'json');
  assert.deepEqual(copy(r.campaigns.map(c => [c.name, c.aliases, c.machine, new Date(c.start).toISOString(), new Date(c.end).toISOString(), c.category, c.precision])), [
    ['Humble Book Bundle: A Shelf', ['Humble Book Bundle: A Shelf (long)'], 'ashelf_bookbundle', '2023-05-01T18:00:00.000Z', '2023-05-22T18:00:00.000Z', 'books', 'window'],
    ['Game Pack', ['Game Pack (long)'], 'gp_bundle', '2023-05-03T18:00:00.000Z', '2023-05-17T18:00:00.000Z', 'games', 'window']]);
  assert(!JSON.stringify(r).includes('Long text') && !JSON.stringify(r).includes('img/x.png'), 'no page content');
  // 2016: a JavaScript model; braces inside strings do not confuse the reader.
  const model = `<title>Humble Comics Bundle: Ghosts presented by IDW (pay what you want and help charity)</title><script>window.models.bundle = {"human_name": "Humble Comics Bundle: Ghosts presented by IDW", "machine_name": "ghosts_bookbundle", "pretty_path": "/books/ghosts", "note": "a } brace {", "start": "2016-06-01T18:00:00", "end": "2016-06-15T18:00:00", "media_type": "comic"};</script>`;
  const m = extract(model, '20160602030229');
  assert.deepEqual(copy(m.campaigns.map(c => [c.name, c.machine, c.precision, new Date(c.start).toISOString().slice(0, 10)])), [['Humble Comics Bundle: Ghosts presented by IDW', 'ghosts_bookbundle', 'window', '2016-06-01']]);
  // 2014: the title names the bundle and the countdown gives its window.
  const old = `<title>Humble eBook Bundle 4 (pay what you want and help charity)</title><script>var timing = {"start": 1401300000, "end": 1402509600};</script>`;
  assert.deepEqual(copy(extract(old, '20140607114934').campaigns.map(c => [c.name, c.precision, new Date(c.start).toISOString()])), [['Humble eBook Bundle 4', 'window', '2014-05-28T18:00:00.000Z']]);
  // A countdown that does not contain the capture time is someone else's: only a sighting.
  const other = `<title>Humble eBook Bundle 5 (pay what you want and help charity)</title><script>var timing = {"start": 1301300000, "end": 1302509600};</script>`;
  assert.deepEqual(copy(extract(other, '20140607114934').campaigns.map(c => [c.precision, new Date(c.start).toISOString().slice(0, 10)])), [['sighting', '2014-06-07']]);
  assert.equal(extract('<title>Books</title><div>shell</div>', '20240601000000').mode, 'none');
  // 2018 home pages: an array of live bundles with end dates only, read as sightings at the capture
  // time (no start is inferred); a bundle that already ended is not live.
  const mosaic = `<script>var mosaic = [{"products": [{"machine_name": "a_bookbundle", "tile_name": "Humble Book Bundle: A", "end_date": "2018-01-23T19:00:00"}, {"machine_name": "b_bundle", "tile_name": "Humble B Bundle", "end_date": "2018-01-20T19:00:00"}, {"machine_name": "old_bundle", "tile_name": "Humble Old Bundle", "end_date": "2017-12-01T19:00:00"}]}];</script>`;
  const m18 = extract(mosaic, '20180110023754');
  assert.equal(m18.mode, 'json');
  assert.deepEqual(copy(m18.campaigns.map(c => [c.name, c.precision, new Date(c.start).toISOString().slice(0, 10)])), [['Humble Book Bundle: A', 'sighting', '2018-01-10'], ['Humble B Bundle', 'sighting', '2018-01-10']]);
  assert.equal(titleBundle('<title>Humble Bundle | Pay what you want</title>'), null);
  // 2012-2013 titles: "The Humble eBook Bundle (pay what you want and help charity)".
  assert.equal(titleBundle('<title>The Humble eBook Bundle (pay what you want and help charity)</title>'), 'Humble eBook Bundle');
  assert.equal(titleBundle('<title>Humble Weekly Bundle: Fun &amp; Games (pay what you want and help charity)</title>'), 'Humble Weekly Bundle: Fun & Games');
});
test('the builder merges captures into one campaign per window, keeps reruns apart, and renders a loadable index', () => {
  const t = (s) => Date.parse(s + 'T18:00:00Z');
  const camp = (name, machine, s, e, precision = 'window') => ({name, aliases: [], machine, start: t(s), end: t(e), category: 'books', precision});
  const captures = [
    {page: 'books', ts: '20230502000000', status: 'ok', mode: 'json', campaigns: [camp('Humble Book Bundle: A Shelf', 'ashelf', '2023-05-01', '2023-05-22')]},
    {page: 'home', ts: '20230512000000', status: 'ok', mode: 'json', campaigns: [camp('Humble Book Bundle: A Shelf', 'ashelf', '2023-05-01', '2023-05-29')]},
    {page: 'books', ts: '20240502000000', status: 'ok', mode: 'json', campaigns: [camp('Humble Book Bundle: A Shelf', 'ashelf', '2024-05-01', '2024-05-22')]},
    {page: 'books', ts: '20150101000000', status: 'ok', mode: 'title', campaigns: [camp('Humble eBook Bundle 9', null, '2015-01-01', '2015-01-01', 'sighting')]},
    {page: 'books', ts: '20150110000000', status: 'ok', mode: 'title', campaigns: [camp('Humble eBook Bundle 9', null, '2015-01-10', '2015-01-10', 'sighting')]},
    // An expired bundle's own page, crawled a year later: not a sighting of a rerun.
    {source: 'cc', page: 'books-bundle', url: 'https://www.humblebundle.com/books/ebook-bundle-9', ts: '20160110000000', status: 'ok', mode: 'title', campaigns: [camp('Humble eBook Bundle 9', null, '2016-01-10', '2016-01-10', 'sighting')]},
    {page: 'books', ts: '20150301000000', status: 'failed', mode: 'none', campaigns: [camp('Never', null, '2015-03-01', '2015-03-01', 'sighting')]}
  ];
  const r = merge(captures);
  assert.deepEqual(copy(r.campaigns), [
    ['Humble eBook Bundle 9', [], null, '2015-01-01', '2015-01-10', null, 's'],
    ['Humble Book Bundle: A Shelf', [], 'ashelf', '2023-05-01', '2023-05-29', 'books', 'w'],
    ['Humble Book Bundle: A Shelf', [], 'ashelf', '2024-05-01', '2024-05-22', 'books', 'w']]);
  // Each capture covers 3.5 days either side; captures 10 days apart leave a gap.
  assert.deepEqual(copy(r.observed.all), [['2023-04-28', '2023-05-05'], ['2023-05-08', '2023-05-15'], ['2024-04-28', '2024-05-05']]);
  assert.equal(r.observed.live.length, 5);
  const ctx = load([], {}, {'campaign-index.js': render(r, {builtAt: '2026-12-01'}), 'campaign-dates.js': fs.readFileSync(new URL('../campaign-dates.js', import.meta.url), 'utf8')});
  assert.equal(ctx.HumbleCampaignDates.lookup('Humble Book Bundle: A Shelf').status, 'ambiguous', 'a rerun under the same name');
  assert.equal(ctx.HumbleCampaignDates.lookup('Humble eBook Bundle 9').date, '2015-01-01');
});

// ------------------------------------------------------------ the packaged index
test('the packaged index loads, holds only campaign facts in the documented columns, and stays compact', () => {
  const src = fs.readFileSync(new URL('../campaign-index.js', import.meta.url), 'utf8');
  const I = load(['campaign-index.js']).HumbleCampaignIndex;
  assert.equal(I.format, 1);
  assert.match(I.builtAt, /^\d{4}-\d{2}-\d{2}$/u);
  assert(Object.isFrozen(I));
  assert.deepEqual(Object.keys(I).sort(), ['builtAt', 'campaigns', 'format', 'observed']);
  assert(src.length < 600 * 1024, 'compact: ' + src.length);
  assert.match(src, /web\.archive\.org/u, 'source attribution');
  let last = '';
  for (const c of I.campaigns) {
    assert.equal(c.length, 7);
    const [name, aliases, machine, start, end, category, precision] = c;
    assert(typeof name === 'string' && name.length > 0 && name.length <= 300 && Array.isArray(aliases) && aliases.every(a => typeof a === 'string'));
    assert(machine === null || /^[a-z0-9_]+$/iu.test(machine), machine);
    assert(/^\d{4}-\d{2}-\d{2}$/u.test(start) && /^\d{4}-\d{2}-\d{2}$/u.test(end) && start <= end && start >= '2010-01-01');
    assert(category === null || typeof category === 'string');
    assert(['w', 's'].includes(precision));
    assert(start >= last, 'sorted by start'); last = start;
  }
  // No purchase, order or account fields of any kind.
  assert.doesNotMatch(src, /purchasedAt|gamekey|purchaseKey|accountId|userId|@[a-z0-9-]+\.[a-z]{2,}/iu);
});

// ------------------------------------------------------------ Common Crawl source (synthetic records)
import zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {pageKind, warcBody, createCommonCrawl} from '../scripts/campaign-index/commoncrawl.mjs';
test('Common Crawl: page kinds, WARC records and the captures read per crawl', () => {
  assert.deepEqual(['https://www.humblebundle.com/', 'https://www.humblebundle.com/books?partner=x', 'https://www.humblebundle.com/books/ghosts-comics-bundle', 'https://www.humblebundle.com/store/x', 'https://www.humblebundle.com/books/a/b', 'https://www.humblebundle.com/login', 'not a url'].map(pageKind),
    ['home', 'books', 'books-bundle', null, null, null, null]);
  const html = '<title>Books</title>';
  const warc = (status, headers, body) => zlib.gzipSync(Buffer.concat([Buffer.from('WARC/1.0\r\nWARC-Type: response\r\n\r\n' + `HTTP/1.1 ${status}\r\n${headers}\r\n\r\n`), body]));
  assert.equal(warcBody(warc('200 OK', 'Content-Type: text/html', Buffer.from(html))), html);
  assert.equal(warcBody(warc('200 OK', 'Content-Encoding: gzip', zlib.gzipSync(html))), html, 'a stored compressed body is decoded');
  assert.equal(warcBody(warc('404 Not Found', 'Content-Type: text/html', Buffer.from(html))), null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-cc-test-')), cc = createCommonCrawl({cache: dir});
  const row = (ts, url, size) => [ts, url, pageKind(url), 'f', 0, size];
  const chosen = cc.choose([row('20210301000000', 'https://www.humblebundle.com/games', 900), row('20210301100000', 'https://www.humblebundle.com/', 500), row('20210302000000', 'https://www.humblebundle.com/books/x-bundle', 100),
    row('20160601000000', 'https://www.humblebundle.com/', 100), row('20160601010000', 'https://www.humblebundle.com/books', 100), row('20160602000000', 'https://www.humblebundle.com/books/a-bundle', 100), row('20160603000000', 'https://www.humblebundle.com/books/a-bundle', 200)]);
  assert.deepEqual(copy(chosen.map(r => r[0] + ' ' + r[2]).sort()), ['20160601000000 home', '20160601010000 books', '20160602000000 books-bundle', '20160603000000 books-bundle', '20210301100000 home', '20210302000000 books-bundle'],
    'per day the home page (else the best other page); before 2019 also the books page and the largest capture of each book bundle page');
  fs.rmSync(dir, {recursive: true, force: true});
});
test('Common Crawl: the static capture index is searched for Humble captures, including those at block edges', async () => {
  // A synthetic crawl: index blocks of four sorted capture lines; Humble's captures straddle blocks.
  const keys = [];
  for (let i = 0; i < 3003; i++) keys.push(`com,aaa${String(i).padStart(4, '0')})/ 20210301000000`);
  for (let i = 0; i < 25; i++) keys.push(`com,humblebundle)/${['', 'books', 'books/x-bundle', 'store/item', 'games'][i % 5]} 202103${String(1 + i).padStart(2, '0')}000000`);
  for (let i = 0; i < 3000; i++) keys.push(`com,zzz${String(i).padStart(4, '0')})/ 20210301000000`);
  const urlOf = k => { const p = k.split(' ')[0].split(')/')[1]; return 'https://www.humblebundle.com/' + p; };
  const line = k => `${k} {"url": "${k.startsWith('com,humblebundle') ? urlOf(k) : 'https://example.com/'}", "status": "200", "mime": "text/html", "length": "10", "offset": "5", "filename": "crawl-data/x.warc.gz"}`;
  let shard = Buffer.alloc(0), cluster = '';
  for (let i = 0; i < keys.length; i += 4) {
    const block = zlib.gzipSync(keys.slice(i, i + 4).map(line).join('\n') + '\n');
    cluster += `${keys[i]}\tcdx-00000.gz\t${shard.length}\t${block.length}\t${i / 4 + 1}\n`;
    shard = Buffer.concat([shard, block]);
  }
  const files = {'cluster.idx': Buffer.from(cluster, 'latin1'), 'cdx-00000.gz': shard};
  assert(files['cluster.idx'].length > 3 * 8192, 'large enough for the binary search to run');
  assert.notEqual(3003 % 4, 0, 'Humble captures begin inside a block');
  const saved = globalThis.fetch;
  globalThis.fetch = async (url, {headers}) => {
    const name = url.split('/').pop(), data = files[name];
    if (!data) return new Response('', {status: 404});
    const [, a, b] = /bytes=(\d+)-(\d+)/u.exec(headers.range);
    return new Response(data.subarray(+a, Math.min(data.length, +b + 1)), {status: 206, headers: {'content-range': `bytes ${a}-${b}/${data.length}`}});
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-cc-test-'));
  try {
    const rows = await createCommonCrawl({cache: dir, pace: 0}).captures('CC-TEST');
    // 25 Humble captures, of which the store pages (5) are not campaign pages.
    assert.equal(rows.length, 20);
    assert.deepEqual(copy([...new Set(rows.map(r => r[2]))].sort()), ['books', 'books-bundle', 'games', 'home']);
    assert.equal(rows[0][0], '20210301000000'); assert.equal(rows.at(-1)[0], '20210325000000');
    assert.deepEqual(copy(rows[0].slice(3)), ['crawl-data/x.warc.gz', 5, 10]);
    // Negative control: reading only blocks that start with Humble's key misses the captures at the
    // end of the block before them.
    const src = fs.readFileSync(new URL('../scripts/campaign-index/commoncrawl.mjs', import.meta.url), 'utf8'), from = '          blocks.push({ key, cdx, offset: +offset, length: +length });';
    assert.equal(src.split(from).length, 2);
    const alt = path.join(dir, 'commoncrawl-altered.mjs');
    fs.writeFileSync(alt, src.replace(from, '          if (key.startsWith(PREFIX)) blocks.push({ key, cdx, offset: +offset, length: +length });'));
    const broken = await (await import(pathToFileURL(alt).href)).createCommonCrawl({cache: path.join(dir, 'b'), pace: 0}).captures('CC-TEST');
    assert(broken.length < 20, 'the altered search loses captures: ' + broken.length);
  } finally { globalThis.fetch = saved; fs.rmSync(dir, {recursive: true, force: true}); }
});
