import test from 'node:test';
import assert from 'node:assert/strict';
import {load, copy, ACCOUNT, OTHER} from './download-fixture.mjs';

const FILES = ['library-entitlements.js', 'download-paths.js', 'download-core.js', 'download-humble.js'];
const ctx = load(FILES), H = ctx.HumbleDownloads, E = ctx.HumbleLibraryEntitlements;
const SCOPE = {principalId: 'principal-A', userId: 'hub-A'};
const ACTION = 'a1'.repeat(20), NEXT_ACTION = 'c3'.repeat(20);

// ------------------------------------------------------------ synthetic provider pages
const file = (name, web, size = 1000, md5 = null) => ({id: 'f-' + web, name, url: {web}, fileSize: size, md5, sha1: null});
const item = (id, title, files, extra = {}) => ({id, title, type: 'download_drm_free', giftStatus: 'unassigned', revoked: null, temporaryAccess: null,
  downloads: [{id: 'dl-' + id, platform: extra.platform ?? 'ebook', ...(extra.key ? {key: extra.key} : {}), downloadStruct: files}], ...extra.fields});
const key = (id, title) => ({id, title, type: 'steam', redemptionData: {keyFormatted: 'SYNTHETIC_KEY_SECRET'}});
function detailPage({purchaseId = 'purchase-1', principal = 'principal-A', authUser = {id: principal}, items, keys = [key('k1', 'Game')], chunks = ['static/chunks/app-shell.js', 'static/chunks/product-downloads.js'], parent = {}}) {
  const modules = [`1:I${JSON.stringify(['1', chunks, 'ProductKeysDownloads'])}`, `2:I${JSON.stringify(['2', [], 'AuthProvider'])}`];
  const models = [['$', '$L2', null, {user: authUser}], ['$', '$L1', null, {productEntitlementId: purchaseId, userLibraryItem: {id: 'detail', title: 'Synthetic Book Bundle', userId: 'hub-A', entitlements: {downloads: items, keys}, ...parent}}]];
  return modules.join('\n') + '\n0:' + JSON.stringify(models) + '\n';
}
const chunk = id => `self.x=1;(0,r.createServerReference)("${'b2'.repeat(20)}",r.callServer,void 0,r.findSourceMapURL,"revealKey");` +
  (id ? `let s=(0,r.createServerReference)("${id}",r.callServer,void 0,r.findSourceMapURL,"getSignedUrlsForEntitlements");` : '');
const signed = (map) => `0:{"a":"$@1","f":"","b":"build"}\n1:${JSON.stringify({ok: true, data: {signedUrls: map}})}\n`;
const response = (body, {status = 200, type = 'text/x-component', headers = {}} = {}) => ({ok: status >= 200 && status < 300, status, type: 'basic', redirected: false, url: '',
  headers: {get: k => ({'content-type': type, ...headers})[k.toLowerCase()] ?? null}, text: async () => body});

const BOOK = [item('item-1', 'Synthetic Prose', [file('EPUB', 'synthetic prose.epub', 500, 'a'.repeat(32)), file('PDF', 'synthetic prose (print).pdf', 900)]),
  item('item-2', 'Synthetic Audio', [file('MP3', 'synthetic_audio_mp3.zip', 9000), file('Supplement', 'synthetic_audio_extras.zip', 50)], {platform: 'audio'})];
test('download detail resolves a Flight user reference and requires confirmation only when both identifiers are unavailable', () => {
  const scope = {purchaseId: 'purchase-1', ...SCOPE};
  const parse = (options, confirmed = false) => H.parseDetail(E.flight(detailPage({items: BOOK, ...options})), {...scope, confirmed});
  assert.equal(H.parseDetail(E.flight(detailPage({items: BOOK, authUser: '$3'}) + '3:{"id":"principal-A"}\n'), scope).items.length, 2);
  assert.equal(parse({authUser: {}}).items.length, 2, 'matching purchase owner is independent evidence');
  const unavailable = {authUser: {}, parent: {userId: null}};
  assert.throws(() => parse(unavailable), {code: 'account-unavailable'});
  assert.equal(parse(unavailable, true).items.length, 2);
  assert.throws(() => parse({...unavailable, purchaseId: 'purchase-2'}, true), {code: 'incompatible'});
  assert.throws(() => parse({...unavailable, parent: {userId: null, entitlements: null}}, true), {code: 'incompatible'});
  assert.throws(() => parse({...unavailable, authUser: null}, true), {code: 'signin'});
  assert.throws(() => parse({...unavailable, principal: 'principal-B', authUser: {id: 'principal-B'}}, true), {code: 'account'});
  assert.throws(() => parse({authUser: {}, parent: {userId: 'hub-B'}}, true), {code: 'account'});
});
function provider(o = {}) {
  const requests = [], state = {action: o.action ?? ACTION, items: o.items ?? BOOK, principal: o.principal ?? 'principal-A'};
  const fetcher = async (path, init = {}) => {
    requests.push({path, method: init.method ?? 'GET', headers: copy(init.headers ?? {}), body: init.body, credentials: init.credentials});
    if (path.startsWith('/_next/static/chunks/')) return response(path.endsWith('product-downloads.js') || path.includes('/page-') ? chunk(state.action) : 'self.y=2;', {type: 'application/javascript'});
    if (path.startsWith('/home/library/') && init.method !== 'POST') {
      const frames = detailPage({purchaseId: decodeURIComponent(path.split('/').at(-1)), principal: state.principal, items: state.items, ...o.accountDetail, ...(o.html ? {chunks: []} : {})});
      // o.html: an HTML page whose module references name no chunks; its <script src> list does.
      return o.html ? response(o.html.map(src => '<script src="' + src + '" async=""></script>').join('') + '<script>self.__next_f.push(' + JSON.stringify([1, frames]) + ')</script>', {type: 'text/html; charset=utf-8'}) : response(frames);
    }
    if (init.method === 'POST') {
      if (o.post) return o.post(init, state);
      if (init.headers['Next-Action'] !== state.action) return response('Server action not found.', {status: o.staleStatus ?? 404, type: 'text/plain'});
      const [[id]] = JSON.parse(init.body), it = state.items.find(i => i.id === id);
      const map = {[`synthetic_${id}`]: {[`dk-${id}`]: Object.fromEntries(it.downloads[0].downloadStruct.map(s => [H.encodeLink(s.url.web), `https://dl.humble.com/${encodeURIComponent(s.url.web)}?gamekey=SYNTHETIC_SECRET&ttl=1`]))}};
      return response(signed(map));
    }
    throw Error('Unexpected synthetic request ' + path);
  };
  const clock = {t: 0}, sleeps = [];
  const source = H.createSource({fetcher, now: () => clock.t, sleep: async ms => { sleeps.push(ms); clock.t += ms; }});
  return {requests, state, fetcher, source, sleeps, clock};
}
const refOf = (itemId, link) => ({purchaseId: 'purchase-1', itemId, link, downloadKey: null});
test('a signing conflict retires the old action and retries only with a different discovered action', async () => {
  const ref = refOf('item-1', 'synthetic prose.epub');
  const updated = provider({action: NEXT_ACTION, staleStatus: 409});
  await updated.source.sign({ref, scope: SCOPE, hint: ACTION});
  assert.deepEqual(updated.requests.filter(r => r.method === 'POST').map(r => r.headers['Next-Action']), [ACTION, NEXT_ACTION]);
  const same = provider({post: () => response('Conflict', {status: 409})});
  await assert.rejects(same.source.sign({ref, scope: SCOPE, hint: ACTION}), {code: 'download-action-unavailable'});
  assert.equal(same.requests.filter(r => r.method === 'POST').length, 1);
  assert.equal(same.source.action, null);
  assert.equal(same.source.report().signing[0].status, 409);
});
test('confirmed downloads still require current exact file evidence and a successful provider signing response', async () => {
  const accountDetail = {authUser: {}, parent: {userId: null}};
  const ref = refOf('item-1', 'synthetic prose.epub');
  const p = provider({accountDetail});
  await assert.rejects(p.source.sign({ref, scope: SCOPE}), {code: 'account-unavailable'});
  const scope = {...SCOPE, confirmed: true};
  await assert.rejects(p.source.sign({ref: {...ref, link: 'other.epub'}, scope}), {code: 'file-missing'});
  assert.equal(p.requests.filter(x => x.method === 'POST').length, 0);
  assert.equal(new URL(await p.source.sign({ref, scope})).hostname, 'dl.humble.com');
  assert.equal(p.requests.filter(x => x.method === 'POST').length, 1);
  accountDetail.authUser = {id: 'principal-B'};
  await assert.rejects(p.source.sign({ref, scope}), {code: 'account'});
  assert.equal(p.requests.filter(x => x.method === 'POST').length, 1, 'confirmed scope is rechecked before signing');
});

// ------------------------------------------------------------ saved inventory
function observation(nativeId, title, o = {}) {
  return {scope: SCOPE, namespace: o.namespace ?? 'download_drm_free', nativeId, title, parentId: o.parentId ?? 'purchase-1', parentTitle: o.parentTitle ?? 'Humble Book Bundle: Synthetic', source: 'authenticated-humble-library',
    observedAt: '2026-11-01T00:00:00.000Z', firstObservedAt: '2026-11-01T00:00:00.000Z', delivery: o.delivery ?? {platforms: ['ebook'], formats: ['epub', 'pdf']},
    eligibility: {expired: false, preOrdered: false, outOfStock: false, redeemable: true, directRedeem: false, parentPreOrder: false, revoked: null, temporaryAccess: null, giftStatus: o.gift ?? 'unassigned', parentType: 'bundle',
      integration: 'none', redemptionGroups: 'none', unavailableBefore: {state: 'none', value: null}, unavailableAfter: {state: 'none', value: null}, redeemedAt: {state: 'none', value: null}}};
}
function savedState(observations = [observation('item-1', 'Synthetic Prose'), observation('item-2', 'Synthetic Audio', {delivery: {platforms: ['audio'], formats: ['mp3']}}), observation('k1', 'Game', {namespace: 'steam', delivery: null})], extra = {}) {
  return {humbleAccountId: ACCOUNT, libraryItems: [], historicalLibraryItems: [], mediaTypeOverrides: {},
    libraryEntitlements: {version: 1, scopes: [{...SCOPE, localAccountId: ACCOUNT, profileLabel: '', observations, lastScan: null, sync: null}]}, ...extra};
}

test('signed links are accepted only from HTTPS Humble download hosts', () => {
  for (const ok of ['https://dl.humble.com/a.epub?t=1', 'https://cdn.humble.com/x', 'https://dl.humblebundle.com/x']) assert.equal(H.allowUrl(new URL(ok)), true, ok);
  for (const bad of ['http://dl.humble.com/a', 'https://dl.humble.com:8443/a', 'https://synthetic@cdn.humble.com/a', 'https://humble.com.evil.example/a', 'https://evilhumble.com/a', 'https://127.0.0.1/a', 'ftp://dl.humble.com/a']) assert.equal(H.allowUrl(new URL(bad)), false, bad);
});
test('downloadable purchases come only from the active saved account’s existing Library records', () => {
  const inv = H.inventory(savedState([observation('item-1', 'Synthetic Prose'), observation('gone', 'Gifted Book', {gift: 'gifted'}), observation('k1', 'Game', {namespace: 'steam', delivery: null}), observation('k2', 'Only Key', {namespace: 'steam', delivery: null, parentId: 'keys-only'})]));
  assert.deepEqual(copy(inv.scope), SCOPE);
  assert.equal(inv.purchases.length, 1, 'purchases without DRM-free items are not listed');
  const p = inv.purchases[0];
  assert.equal(p.otherEntitlements, 1); assert.deepEqual(copy(p.items.map(i => [i.itemId, i.admitted, i.contentType])), [['item-1', true, 'book'], ['gone', false, 'book']]);
  assert.equal(H.inventory({...savedState(), humbleAccountId: OTHER}).purchases.length, 0, 'another saved account sees nothing');
  assert.equal(H.inventory({humbleAccountId: ACCOUNT}).scope, null);
});
test('purchase details become exact, verified files; everything else is reported, not guessed', () => {
  const items = [...BOOK,
    item('item-3', 'Absolute Link', [file('PDF', 'https://dl.humble.com/signed.pdf?gamekey=SYNTHETIC_SECRET')]),
    item('item-4', 'Traversal', [file('PDF', '../../etc/passwd'), file('EPUB', 'ok.epub')]),
    item('item-5', 'Twice', [file('PDF', 'a.pdf')]), item('item-5', 'Twice', [file('PDF', 'b.pdf')]),
    {id: 'item-6', title: 'Broken', type: 'download_drm_free', downloads: 'not-a-list'},
    item('item-7', 'Not In Saved Library', [file('PDF', 'n.pdf')]),
    {...item('item-8', 'Gifted Away', [file('PDF', 'g.pdf')]), giftStatus: 'gifted'},
    {id: null, title: 'No identity', type: 'download_drm_free'}];
  const f = E.flight(detailPage({items}));
  const detail = H.parseDetail(f, {purchaseId: 'purchase-1', ...SCOPE});
  const status = Object.fromEntries(detail.items.filter(i => i.itemId).map(i => [i.itemId, i.status]));
  assert.deepEqual(status, {'item-1': 'downloadable', 'item-2': 'downloadable', 'item-3': 'unresolved', 'item-4': 'downloadable', 'item-5': 'ambiguous', 'item-6': 'no-files', 'item-7': 'downloadable', 'item-8': 'not-accessible'});
  assert.equal(detail.otherEntitlements, 1);
  const obs = ['item-1', 'item-2', 'item-3', 'item-4', 'item-5', 'item-6', 'item-8', 'item-9'].map(id => observation(id, 'T ' + id));
  const inv = H.inventory(savedState(obs)), purchase = inv.purchases[0];
  const r = H.admit({purchase, detail, accountId: ACCOUNT, scope: SCOPE, observedAt: '2026-12-01T00:00:00.000Z'});
  const res = Object.fromEntries(r.items.map(i => [i.itemId, i.resolution]));
  assert.deepEqual(res, {'item-1': 'verified', 'item-2': 'verified', 'item-3': 'unresolved', 'item-4': 'verified', 'item-5': 'unresolved', 'item-6': 'no-direct-download', 'item-8': 'not-accessible', 'item-9': 'missing-at-provider', 'item-7': 'not-in-library'});
  assert.deepEqual(copy(r.files.map(f => [f.itemId, f.format, f.supplemental, f.fileName])).sort(), [
    ['item-1', 'epub', false, 'synthetic prose.epub'], ['item-1', 'pdf', false, 'synthetic prose (print).pdf'], ['item-2', 'mp3', false, 'synthetic_audio_mp3.zip'], ['item-2', 'zip', true, 'synthetic_audio_extras.zip'], ['item-4', 'epub', false, 'ok.epub']].sort());
  const text = JSON.stringify(r);
  assert(!text.includes('SYNTHETIC_SECRET') && !text.includes('https://'), 'no links are kept, signed or absolute');
  assert(!text.includes('SYNTHETIC_KEY_SECRET'));
  const again = H.admit({purchase, detail: H.parseDetail(E.flight(detailPage({items: [...items].reverse()})), {purchaseId: 'purchase-1', ...SCOPE}), accountId: ACCOUNT, scope: SCOPE, observedAt: '2026-12-02T00:00:00.000Z'});
  assert.deepEqual(new Set(again.files.map(f => f.fileKey)), new Set(r.files.map(f => f.fileKey)), 'file identities are stable');
});
test('redemption keys in the same page are never read', () => {
  let reads = 0;
  const guarded = load(FILES);
  guarded.JSON = {stringify: JSON.stringify, parse: v => { const r = JSON.parse(v); const walk = o => { if (!o || typeof o !== 'object') return; for (const k of Object.keys(o)) { if (k === 'keyFormatted') Object.defineProperty(o, k, {enumerable: true, get() { reads++; throw Error('secret read'); }}); else walk(o[k]); } }; walk(r); return r; }};
  const detail = guarded.HumbleDownloads.parseDetail(guarded.HumbleLibraryEntitlements.flight(detailPage({items: BOOK, keys: [key('k1', 'A'), key('k2', 'B')]})), {purchaseId: 'purchase-1', ...SCOPE});
  assert.equal(detail.otherEntitlements, 2); assert.equal(reads, 0);
});
test('details from another Humble account or another purchase are refused', () => {
  assert.throws(() => H.parseDetail(E.flight(detailPage({items: BOOK, principal: 'principal-B'})), {purchaseId: 'purchase-1', ...SCOPE}), e => e.code === 'account');
  assert.throws(() => H.parseDetail(E.flight(detailPage({items: BOOK, parent: {userId: 'hub-B'}})), {purchaseId: 'purchase-1', ...SCOPE}), e => e.code === 'account');
  assert.throws(() => H.parseDetail(E.flight(detailPage({items: BOOK, purchaseId: 'purchase-2'})), {purchaseId: 'purchase-1', ...SCOPE}), e => e.code === 'incompatible');
});
test('format and link helpers', () => {
  assert.equal(H.formatOf('MP3', 'x/book_mp3.zip'), 'mp3'); assert.equal(H.formatOf('Supplement', 'x.zip'), 'zip'); assert.equal(H.formatOf('PDF (HD)', 'x_hd.pdf'), 'pdf');
  assert.equal(H.formatOf('Download', 'x.cbz'), 'cbz'); assert.equal(H.formatOf('EPUB', 'noext'), 'epub'); assert.equal(H.formatOf(null, 'noext'), 'unknown');
  assert.equal(H.encodeLink("a/b c(1)!'*.cbz"), 'a/b%20c%281%29%21%27%2A.cbz');
  for (const bad of ['/root.pdf', 'https://x/y', '//x/y', 'a/../b', 'a\\b', 'a//b', '', 'a\nb']) assert.equal(H.relativeLink(bad), null, bad);
});

// ------------------------------------------------------------ signing
test('signing discovers the action from the page, signs one entitlement and returns only that file’s link', async () => {
  const p = provider();
  const url = await p.source.sign({ref: refOf('item-1', 'synthetic prose (print).pdf'), scope: SCOPE});
  assert.equal(url, 'https://dl.humble.com/synthetic%20prose%20(print).pdf?gamekey=SYNTHETIC_SECRET&ttl=1');
  const post = p.requests.find(r => r.method === 'POST');
  assert.equal(post.path, '/home/library/purchase-1'); assert.equal(post.headers['Next-Action'], ACTION); assert.equal(post.body, '[["item-1"]]'); assert.equal(post.headers['Content-Type'], 'text/plain;charset=UTF-8');
  assert(p.requests.filter(r => r.path.startsWith('/_next/')).every(r => r.credentials === 'omit'), 'static assets are fetched without credentials');
  // The page and action are reused for the next file; requests are spaced.
  await p.source.sign({ref: refOf('item-2', 'synthetic_audio_mp3.zip'), scope: SCOPE});
  assert.equal(p.requests.filter(r => r.path.startsWith('/_next/')).length, 2);
  assert(p.sleeps.length > 0 && p.sleeps.every(ms => ms <= 1000));
});
test('without module chunk references, the action is found from the purchase page’s own script list', async () => {
  const route = '/_next/static/chunks/app/(library)/home/library/%5Bid%5D/page-0a1b2c.js';
  const p = provider({html: ['/_next/static/chunks/webpack-1.js', 'https://cdn.example/_next/static/chunks/page-evil.js', '/_next/static/chunks/../secret/page-x.js', route, '/_next/static/chunks/main-app-2.js?dpl=abc']});
  const url = await p.source.sign({ref: refOf('item-1', 'synthetic prose.epub'), scope: SCOPE});
  assert.match(url, /^https:\/\/dl\.humble\.com\//u);
  const chunks = p.requests.filter(r => r.path.startsWith('/_next/')).map(r => r.path);
  assert.deepEqual(chunks, [route], 'the route chunk is read first; other origins and traversal are never fetched');
  assert(p.requests.filter(r => r.path.startsWith('/_next/')).every(r => r.credentials === 'omit'));
  const d = p.source.report().discovery.at(-1);
  assert.equal(d.source, 'page-scripts'); assert.equal(d.chunkPaths, 0); assert.equal(d.htmlChunkPaths, 3); assert.equal(d.candidates, 1);
  // Only a shape of where it was found: no hash or number from the path.
  assert.equal(d.foundIsRouteChunk, true); assert(!/\d/u.test(d.foundPathShape) && d.foundPathShape.startsWith('/_next/static/chunks/app/'), d.foundPathShape);
  assert.deepEqual([...H.htmlChunkPaths('<script src="/_next/static/chunks/a.js"></script><script src="/_next/static/chunks/app/x/page-1.js"></script>')], ['/_next/static/chunks/app/x/page-1.js', '/_next/static/chunks/a.js']);
});
test('a remembered action skips discovery after a reload; a stale one is replaced; concurrent requests share one discovery', async () => {
  // A reloaded tab (fresh source) given the remembered identifier signs without reading scripts.
  const warm = provider(); await warm.source.sign({ref: refOf('item-1', 'synthetic prose.epub'), scope: SCOPE, hint: ACTION});
  assert.equal(warm.requests.filter(r => r.path.startsWith('/_next/')).length, 0, 'no script read');
  assert.equal(warm.source.report().actionFrom, 'remembered');
  // A stale remembered identifier costs one refused request, then discovery finds the current one.
  const stale = provider({action: NEXT_ACTION}); await stale.source.sign({ref: refOf('item-1', 'synthetic prose.epub'), scope: SCOPE, hint: ACTION});
  assert.deepEqual(copy(stale.requests.filter(r => r.method === 'POST').map(r => r.headers['Next-Action'])), [ACTION, NEXT_ACTION]);
  assert.equal(stale.source.action, NEXT_ACTION);
  // Anything that is not an identifier is ignored.
  const odd = provider(); await odd.source.sign({ref: refOf('item-1', 'synthetic prose.epub'), scope: SCOPE, hint: 'javascript:alert(1)'});
  assert.equal(odd.source.report().actionFrom, 'discovered');
  // Two files signed at once: one discovery, not two.
  const both = provider(); await Promise.all(['synthetic prose.epub', 'synthetic prose (print).pdf'].map(l => both.source.sign({ref: refOf('item-1', l), scope: SCOPE})));
  assert.equal(both.requests.filter(r => r.path.endsWith('product-downloads.js')).length, 1);
  // The background remembers what a tab reports, and offers it next time; a link is never remembered.
  let saved = null; const sent = [];
  const area = {get: async () => copy(savedState())}, remote = {send: async m => { sent.push(copy(m)); return {ok: true, url: 'https://dl.humble.com/x?t=SECRET', action: ACTION}; }};
  const bg = H.backgroundProvider({area, remote, actions: {get: async () => saved, set: async v => { saved = v; }}});
  const item = {accountId: ACCOUNT, file: {providerRef: {...refOf('item-1', 'a.epub'), ...SCOPE}}};
  assert.deepEqual(copy(await bg.acquire(item)), {ok: true, url: 'https://dl.humble.com/x?t=SECRET'});
  assert.equal(saved, ACTION); await bg.acquire(item); assert.equal(sent[1].hint, ACTION);
});
test('a changed action identifier is rediscovered once; a persistent mismatch stops with an action error', async () => {
  const p = provider(); await p.source.sign({ref: refOf('item-1', 'synthetic prose.epub'), scope: SCOPE});
  p.state.action = NEXT_ACTION; p.clock.t += 600000;
  const url = await p.source.sign({ref: refOf('item-1', 'synthetic prose.epub'), scope: SCOPE});
  assert.match(url, /^https:\/\/dl\.humble\.com\//u);
  assert.deepEqual(p.requests.filter(r => r.method === 'POST').map(r => r.headers['Next-Action']), [ACTION, ACTION, NEXT_ACTION]);
  const broken = provider({post: () => response('Server action not found.', {status: 404, type: 'text/plain'})});
  await assert.rejects(broken.source.sign({ref: refOf('item-1', 'synthetic prose.epub'), scope: SCOPE}), e => e.code === 'download-action-unavailable');
  assert.equal(broken.requests.filter(r => r.method === 'POST').length, 2);
  for (const source of [chunk(null), chunk(ACTION) + chunk(NEXT_ACTION)]) {
    const none = provider({post: () => { throw Error('must not sign'); }});
    const f = none.fetcher;
    const s = H.createSource({fetcher: async (path, init) => path.endsWith('product-downloads.js') ? response(source, {type: 'application/javascript'}) : f(path, init), now: () => 0, sleep: async () => {}});
    await assert.rejects(s.sign({ref: refOf('item-1', 'synthetic prose.epub'), scope: SCOPE}), e => e.code === 'download-action-unavailable');
    assert.equal(none.requests.filter(r => r.method === 'POST').length, 0);
  }
});
test('provider failures map to sign-in, rate-limit, transient and refusal outcomes', async () => {
  const cases = [
    [() => response(signed({}).replace('{"ok":true,"data":{"signedUrls":{}}}', '{"ok":false,"code":"not_authenticated"}')), 'signin'],
    [() => response('', {status: 401, type: 'text/html'}), 'signin'],
    [() => response('', {status: 429, headers: {'retry-after': '120'}}), 'rate-limited'],
    [() => response('', {status: 503}), 'transient'],
    [() => response(signed({}).replace('{"ok":true,"data":{"signedUrls":{}}}', '{"ok":false,"code":"upstream_error","retryable":true}')), 'transient'],
    [() => response(signed({}).replace('{"ok":true,"data":{"signedUrls":{}}}', '{"ok":false,"code":"forbidden"}')), 'refused'],
    [() => response(signed({})), 'file-missing'],
    [() => response(signed({a: {x: {'synthetic%20prose.epub': 'https://dl.humble.com/1'}}, b: {y: {'synthetic%20prose.epub': 'https://dl.humble.com/2'}}})), 'ambiguous'],
    [() => response(signed({a: {x: {'synthetic%20prose.epub': 'http://dl.humble.com/1'}}})), 'unexpected-download-host']
  ];
  for (const [post, code] of cases) {
    const p = provider({post});
    const error = await p.source.sign({ref: refOf('item-1', 'synthetic prose.epub'), scope: SCOPE}).then(() => null, e => e);
    assert.equal(H.errorCode(error), code, code);
    if (code === 'rate-limited') assert.equal(error.retryAfter, 120000);
  }
});
test('signing re-checks the account and that Humble still lists the exact entitlement and file', async () => {
  const p = provider({principal: 'principal-B'});
  assert.equal(H.errorCode(await p.source.sign({ref: refOf('item-1', 'synthetic prose.epub'), scope: SCOPE}).catch(e => e)), 'account');
  assert.equal(p.requests.filter(r => r.method === 'POST').length, 0);
  const q = provider();
  assert.equal(H.errorCode(await q.source.sign({ref: refOf('item-1', 'removed.epub'), scope: SCOPE}).catch(e => e)), 'file-missing');
  assert.equal(H.errorCode(await q.source.sign({ref: refOf('item-404', 'x.epub'), scope: SCOPE}).catch(e => e)), 'not-entitled');
  assert.equal(H.errorCode(await q.source.sign({ref: {...refOf('item-1', 'synthetic prose.epub'), downloadKey: 'other'}, scope: SCOPE}).catch(e => e)), 'file-missing');
  assert.equal(q.requests.filter(r => r.method === 'POST').length, 0);
});

// ------------------------------------------------------------ bridge and background provider
test('the Humble tab bridge is off unless enabled and answers only this extension’s background', async () => {
  const make = async enabled => {
    const listeners = [], sent = [], local = load(FILES);
    const runtime = {id: 'ext', onMessage: {addListener: fn => listeners.push(fn)}, sendMessage: async m => { sent.push(m); }};
    local.HumbleDownloads.installBridge({runtime, storage: {get: async () => ({hclDownloadsExperimental: enabled})}, fetcher: provider().fetcher});
    await new Promise(r => setTimeout(r, 5));
    return {listeners, sent};
  };
  const off = await make(false); assert.equal(off.listeners.length, 0); assert.equal(off.sent.length, 0);
  const on = await make(true); assert.equal(on.listeners.length, 1); assert.equal(on.sent[0].type, H.READY);
  const ask = (message, sender) => new Promise(resolve => { const handled = on.listeners[0](message, sender, resolve); if (!handled) resolve('ignored'); });
  const message = {type: H.MESSAGE, op: 'sign', scope: SCOPE, ref: refOf('item-1', 'synthetic prose.epub')};
  assert.equal(await ask(message, {id: 'ext', tab: {id: 3}}), 'ignored', 'a page or content script cannot ask');
  assert.equal(await ask(message, {id: 'other-extension'}), 'ignored');
  assert.equal((await ask({...message, ref: {...message.ref, link: '../x'}}, {id: 'ext'})).code, 'invalid');
  const reply = await ask(message, {id: 'ext'});
  assert.equal(reply.ok, true); assert.match(reply.url, /^https:\/\/dl\.humble\.com\//u);
  const meta = await ask({type: H.MESSAGE, op: 'metadata', purchaseId: 'purchase-1', scope: SCOPE}, {id: 'ext'});
  assert.equal(meta.ok, true); assert.equal(meta.detail.items.length, 2); assert(!JSON.stringify(meta).includes('SYNTHETIC_SECRET'));
});
test('a Humble tab open before downloads were turned on starts answering when they are, and stops when they are turned off', async () => {
  const listeners = [], sent = [], watchers = [], local = load(FILES);
  let enabled = false;
  const runtime = {id: 'ext', onMessage: {addListener: fn => listeners.push(fn)}, sendMessage: async m => { sent.push(m); }};
  const settle = () => new Promise(r => setTimeout(r, 5));
  local.HumbleDownloads.installBridge({runtime, storage: {get: async () => ({hclDownloadsExperimental: enabled})}, changes: {addListener: fn => watchers.push(fn)}, fetcher: provider().fetcher});
  await settle();
  assert.equal(listeners.length, 0); assert.equal(watchers.length, 1);
  const flip = value => { enabled = value; for (const w of watchers) w({hclDownloadsExperimental: {newValue: value}}, 'local'); };
  watchers[0]({hclDownloadsExperimental: {newValue: true}}, 'sync'); await settle();
  assert.equal(listeners.length, 0, 'only the local storage area counts');
  flip(true); await settle();
  assert.equal(listeners.length, 1); assert.equal(sent.at(-1).type, H.READY);
  const ask = message => new Promise(resolve => { if (!listeners[0](message, {id: 'ext'}, resolve)) resolve('ignored'); });
  const message = {type: H.MESSAGE, op: 'metadata', purchaseId: 'purchase-1', scope: SCOPE};
  assert.equal((await ask(message)).ok, true);
  flip(false); await settle();
  assert.equal(await ask(message), 'ignored', 'turned off: the tab no longer answers');
  flip(true); await settle();
  assert.equal(listeners.length, 1, 'turning on again reuses the same bridge');
  assert.equal((await ask(message)).ok, true);
});
test('the background provider re-checks account and entitlement before asking a Humble tab', async () => {
  const sent = [], area = {get: async () => copy(savedState())}, remote = {send: async m => { sent.push(copy(m)); return {ok: true, url: 'https://dl.humble.com/x'}; }};
  const p = H.backgroundProvider({area, remote});
  const item = {accountId: ACCOUNT, file: {providerRef: {...refOf('item-1', 'a.epub'), ...SCOPE}}};
  assert.equal((await p.acquire(item)).ok, true);
  assert.deepEqual(sent[0], {type: H.MESSAGE, op: 'sign', scope: SCOPE, hint: null, ref: {purchaseId: 'purchase-1', itemId: 'item-1', link: 'a.epub', downloadKey: null}});
  assert.equal((await p.acquire({...item, accountId: OTHER})).code, 'account');
  assert.equal((await p.acquire({...item, file: {providerRef: {...item.file.providerRef, principalId: 'principal-B'}}})).code, 'account');
  const revoked = H.backgroundProvider({area: {get: async () => copy(savedState([observation('item-1', 'X', {gift: 'gifted'})]))}, remote});
  assert.equal((await revoked.acquire(item)).code, 'not-entitled');
  assert.equal(sent.length, 1);
});
test('provider tabs fail over and report when none is available', async () => {
  let store = {};
  const session = {get: async d => ({...d, ...copy(store)}), set: async v => { store = {...store, ...copy(v)}; }};
  const tabs = {sendMessage: async id => { if (id === 1) throw Error('Receiving end does not exist'); return {ok: true, tab: id}; }};
  const remote = H.createRemote({tabs, session});
  assert.equal((await remote.send({})).code, 'provider-unavailable');
  await remote.register(2); await remote.register(1);
  assert.equal((await remote.send({})).tab, 2); assert.equal(await remote.count(), 1);
});
test('a missed registration is recovered using local probes and the library tab is preferred', async () => {
  const checks = [], focused = [];
  const tabs = {
    query: async () => [{id: 1}, {id: 2}, {id: 3}, {id: 4, discarded: true}],
    sendMessage: async (id, request, frame) => {
      assert.equal(request.op, 'bridge-status');
      assert.equal(frame.frameId, 0);
      checks.push(id);
      if (id === 1) throw Error('No receiver');
      return {ready: true, library: id === 3};
    },
    update: async (id, options) => { assert.equal(options.active, true); focused.push(id); }
  };
  const remote = H.createRemote({tabs, session: {get: async value => value, set: async () => {}}});
  assert.equal(await remote.count(), 2);
  assert.deepEqual(checks, [1, 2, 3]);
  assert.equal(await remote.focus(), true);
  assert.deepEqual(focused, [3]);
});
test('a Humble tab signed in to another account or signed out does not stop a tab that can sign', async () => {
  let store = {};
  const session = {get: async d => ({...d, ...copy(store)}), set: async v => { store = {...store, ...copy(v)}; }};
  const replies = {1: {ok: false, code: 'account'}, 2: {ok: false, code: 'signin'}, 3: {ok: true, url: 'https://dl.humble.com/x'}};
  const asked = [], remote = H.createRemote({tabs: {sendMessage: async id => { asked.push(id); return replies[id]; }}, session});
  for (const id of [3, 2, 1]) await remote.register(id); // most recent first: 1, 2, 3
  assert.equal((await remote.send({})).ok, true); assert.deepEqual(asked, [1, 2, 3]);
  assert.equal(await remote.count(), 3, 'refusing tabs stay registered: the account may be switched back');
  delete replies[3]; replies[3] = {ok: false, code: 'rate-limited'}; asked.length = 0;
  assert.equal((await remote.send({})).code, 'rate-limited', 'other failures are reported as they are');
  replies[3] = {ok: false, code: 'account'};
  assert.equal((await remote.send({})).code, 'account', 'when no tab can sign, the first refusal is reported');
});

test('a slow first discovery reports reading, each page checked, then signing; pacing is unchanged', async () => {
  const chunks = [...Array(8).keys()].map(i => `/_next/static/chunks/c${i}.js`).concat('/_next/static/chunks/product-downloads.js');
  const p = provider({html: chunks}), seen = [], t = {now: 0, sleeps: []};
  const source = H.createSource({fetcher: p.fetcher, now: () => t.now, sleep: async ms => { t.sleeps.push(ms); t.now += ms; }, onProgress: e => seen.push(e)});
  const url = await source.sign({ref: refOf('item-1', 'synthetic prose.epub'), scope: SCOPE});
  assert.match(url, /^https:\/\/dl\.humble\.com\//u);
  assert.equal(JSON.stringify(seen[0]), JSON.stringify({stage: 'reading', done: 0, total: 0}));
  const finding = seen.filter(e => e.stage === 'finding');
  assert.deepEqual(finding.map(e => e.done), [0, 1, 2, 3, 4, 5, 6, 7, 8], 'one report per page, in order');
  assert(finding.every(e => e.total === 9));
  assert.equal(seen.at(-1).stage, 'signing');
  assert(t.sleeps.every(ms => ms <= 1000) && t.now >= 10000, 'requests stay spaced about one per second: ' + t.now);
  assert(!JSON.stringify(seen).match(/humble\.com|SECRET|purchase-1|item-1/u), 'reports carry no links or identifiers');
  // A failing progress callback never affects signing.
  const bad = H.createSource({fetcher: provider().fetcher, now: () => 0, sleep: async () => {}, onProgress: () => { throw Error('ui gone'); }});
  assert.match(await bad.sign({ref: refOf('item-1', 'synthetic prose.epub'), scope: SCOPE}), /^https:\/\/dl\.humble\.com\//u);
});
test('the Humble tab sends only stage and counts to the background while signing', async () => {
  const listeners = [], sent = [], local = load(FILES);
  const runtime = {id: 'ext', onMessage: {addListener: fn => listeners.push(fn)}, sendMessage: async m => { sent.push(m); }};
  local.HumbleDownloads.installBridge({runtime, storage: {get: async () => ({hclDownloadsExperimental: true})}, fetcher: provider().fetcher});
  await new Promise(r => setTimeout(r, 5));
  await new Promise(resolve => { listeners[0]({type: H.MESSAGE, op: 'sign', scope: SCOPE, ref: refOf('item-1', 'synthetic prose.epub')}, {id: 'ext'}, resolve); });
  const progress = sent.filter(m => m.type === H.PROGRESS);
  assert(progress.length >= 2 && progress.every(m => Object.keys(m).sort().join() === 'done,stage,total,type'));
});
test('activity summary: acknowledges, names the stage, and shows elapsed time or the next retry', () => {
  const D = load(FILES).LibraryDownloads, now = 1_000_000;
  const item = (state, extra = {}) => ({id: state, state, updatedAt: new Date(now - 23000).toISOString(), nextAttemptAt: null, ...extra});
  const summary = (counts, items, extra = {}) => D.activitySummary({counts, items, ...extra}, now);
  assert.equal(summary({signing: 1}, [item('signing')]).text, 'Getting download links from Humble. 0:23 so far. Nothing needs to be done.');
  const finding = summary({signing: 1}, [item('signing')], {providerProgress: {stage: 'finding', done: 12, total: 34, at: now - 500}}).text;
  assert.match(finding, /12 of 34 scripts checked/u); assert.match(finding, /0:23 so far/u);
  assert.equal(summary({signing: 1}, [item('signing')], {paused: true, providerProgress: {stage: 'finding', done: 12, total: 34, at: now - 500}}).text, finding);
  assert.match(summary({signing: 1}, [item('signing')], {providerProgress: {stage: 'signing', done: 0, total: 0, at: now - 500}}).text, /Requesting the download link/u);
  assert.match(summary({signing: 1}, [item('signing')], {providerProgress: {stage: 'finding', done: 1, total: 3, at: now - 60000}}).text, /^Getting download links from Humble\./u, 'a stale report is not shown');
  assert.equal(summary({'retry-wait': 1}, [item('retry-wait', {nextAttemptAt: now + 12000})]).text, 'Waiting to retry. Next attempt in 0:12.');
  assert.equal(summary({'retry-wait': 1}, [item('retry-wait', {nextAttemptAt: now - 1})]).text, 'Retrying now.');
  assert.equal(summary({queued: 2}, []).text, 'Queued. Starting shortly.');
  assert.equal(summary({starting: 1}, []).text, 'Starting the browser download.');
  assert.equal(summary({downloading: 1}, []), null, 'transfers show their own progress');
  assert.equal(summary({signing: 1}, [item('signing')], {blocked: {reason: 'provider-unavailable'}}), null, 'a blocker is explained by its own message, not as progress');
  assert.equal(summary({queued: 1}, [], {paused: true}), null);
  assert.equal(D.waitDetail(item('signing'), now), 'Getting download link: 0:23 so far.');
  assert.equal(D.waitDetail(item('retry-wait', {nextAttemptAt: now + 65000}), now), 'Next attempt in 1:05.');
  assert.equal(D.waitDetail(item('downloading'), now), '');
});
