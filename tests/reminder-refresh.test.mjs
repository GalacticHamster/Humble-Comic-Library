import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import {fixture, row, child, copy} from './library-entitlements-fixture.mjs';
import {load, uuid, nativeObservation, entitlements, ACCOUNT} from './library-browser-fixture.mjs';

// Key reminders of earlier purchases are revisited by Check recent purchases, a bounded batch at a time,
// even when no purchase is new. Synthetic provider and data only.
const DAY = 86400000;
// n key entitlements, each in its own bundle purchase (parent-0 … parent-n-1), newest first as Humble lists them.
function library(n, options = {}) {
  const rows = Array.from({length: n}, (_, i) => ({...row('key-' + i, 'Synthetic key ' + i), productEntitlementId: 'parent-' + i}));
  const children = rows.map(r => child(r.id, r.title, r.type));
  return Object.assign(fixture({rows, children, groupIds: rows.map(r => r.productEntitlementId), ...options}), {kids: children});
}
const scope = f => f.stored.libraryEntitlements.scopes[0];
const obs = (f, id) => scope(f).observations.find(o => o.nativeId === id);
const details = f => f.requests.filter(r => r.path.startsWith('/home/library/parent-')).length;
const runner = (f, fetcher = f.fetcher) => f.E.createSync({fetcher, store: f.store, settings: {batchPages: 3, pageSize: 5, refreshPages: 1, requestSpacingMs: 500}, sleep: async () => {}});
const sync = async (f, mode, fetcher) => { const s = runner(f, fetcher); await s.start({mode, context: await f.store('entitlementContext'), confirmed: true}); return s.view; };
// Everything saved as if the last full sync was `days` ago (as the reported library: last full sync 14 Nov).
async function age(f, days) {
  const at = new Date(Date.now() - days * DAY).toISOString(), lib = copy(f.stored.libraryEntitlements);
  for (const o of lib.scopes[0].observations) { o.observedAt = at; o.firstObservedAt = at; }
  await f.area.set({libraryEntitlements: lib});
}
const pending = f => f.E.reminderTargets(scope(f), {}, {limit: Infinity, after: 0}).map(t => t.parentId);

test('a check with no new purchase revisits earlier purchases’ keys and records a later reveal', async () => {
  const f = library(12);
  await sync(f, 'full'); await age(f, 30);
  // The key of an older purchase (not on the recent page) was revealed on Humble since the last full sync.
  const revealed = 'key-9';
  const before = details(f), posts = f.requests.filter(r => r.method === 'POST').length;
  f.kids.find(c => c.id === revealed).redeemedAt = '2026-12-01T02:35:00.000Z';
  const view = await sync(f, 'refresh');
  assert.equal(view.phase, 'completed'); assert.equal(scope(f).sync.added, 0, 'nothing new was found');
  assert.equal(obs(f, revealed).eligibility.redeemedAt.state, 'date');
  assert.ok(Date.parse(obs(f, revealed).observedAt) > Date.now() - 60000, 'the revisit is a new observation');
  // The recent page (5 purchases) is read as before; the 7 older pending purchases are revisited once each.
  assert.deepEqual(copy(view.reminders), {targets: 7, read: 7, refreshed: 7, failed: 0, unresolved: 0, stopped: false});
  assert.equal(details(f) - before, 5 + 7);
  assert.equal(f.requests.filter(r => r.method === 'POST').length - posts, 1, 'one recent Library page; no full sync');
  assert.ok(!pending(f).includes('parent-9'), 'a revealed key is no longer a reminder');
  assert.equal(scope(f).observations.length, 12, 'nothing is added or removed');
  // A second check soon after has nothing left to revisit and makes no extra detail request.
  const again = details(f); const second = await sync(f, 'refresh');
  assert.equal(second.reminders?.targets ?? 0, 0); assert.equal(details(f) - again, 5);
});

test('batches are bounded and progress fairly: the purchases not reached are revisited by the next check', async () => {
  const f = library(30);
  await sync(f, 'full'); await age(f, 30);
  const first = await sync(f, 'refresh');
  assert.equal(first.reminders.targets, f.E.REMINDER_PARENTS, 'at most one batch per check');
  const revisited = new Set(scope(f).observations.filter(o => Date.now() - Date.parse(o.observedAt) < 60000).map(o => o.parentId));
  assert.equal(revisited.size, 5 + 20);
  const second = await sync(f, 'refresh');
  assert.equal(second.reminders.targets, 5, 'the 5 purchases left over are next');
  assert.ok(scope(f).observations.every(o => Date.now() - Date.parse(o.observedAt) < 60000), 'every pending key was revisited within two checks');
  assert.equal((await sync(f, 'refresh')).reminders?.targets ?? 0, 0);
});

test('an unreadable purchase is skipped, keeps its saved evidence and does not block the others', async () => {
  const f = library(8);
  await sync(f, 'full'); await age(f, 30);
  const saved = copy(obs(f, 'key-6'));
  let failing = 0;
  const flaky = async (path, init) => path === '/home/library/parent-6' ? (failing++, {ok: false, status: 503, headers: {get: () => 'text/html'}, text: async () => ''}) : f.fetcher(path, init);
  const view = await sync(f, 'refresh', flaky);
  assert.equal(view.phase, 'completed', 'a revisit failure never fails the check');
  assert.equal(view.reminders.failed, 1); assert.equal(view.reminders.read, 2);
  assert.deepEqual(obs(f, 'key-6'), saved, 'stale evidence is kept, not guessed');
  assert.ok(Date.now() - Date.parse(obs(f, 'key-7').observedAt) < 60000);
  // The failed purchase is offered again later, not on every check.
  assert.equal(failing, 1);
  assert.equal((await sync(f, 'refresh', flaky)).reminders?.targets ?? 0, 0); assert.equal(failing, 1);
  assert.ok(f.stored.hclReminderRevisit.attempted['parent-6']);
});

test('a sign-in or account change during the revisit saves nothing from it; the check itself stays completed', async () => {
  for (const response of ['signin', 'foreign']) {
    const f = library(8);
    await sync(f, 'full'); await age(f, 30);
    const saved = copy(scope(f).observations);
    const fetcher = async (path, init) => {
      if (path === '/home/library/parent-7') return response === 'signin' ? {ok: false, status: 401, headers: {get: () => null}, text: async () => ''}
        : {ok: true, status: 200, headers: {get: () => 'text/x-component'}, text: async () => (await (await f.fetcher(path, init)).text()).replace('principal-A', 'principal-B')};
      return f.fetcher(path, init);
    };
    const view = await sync(f, 'refresh', fetcher);
    assert.equal(view.phase, 'completed', response);
    assert.ok(view.reminders.error, response);
    for (const id of ['key-5', 'key-6', 'key-7']) assert.deepEqual(obs(f, id), saved.find(o => o.nativeId === id), response + ' ' + id);
    assert.equal(f.stored.hclLibraryEntitlementControl, null, 'the revisit batch was released');
  }
});

test('every key of a revisited purchase is refreshed: an unrelated trial offer stays a reminder when the tier key is revealed', async () => {
  const rows = [{...row('tier', 'Synthetic Comics - $18 Tier', 'generic'), productEntitlementId: 'parent-old'}, {...row('trial', 'Synthetic 30-day trial offer', 'generic'), productEntitlementId: 'parent-old'},
    ...Array.from({length: 5}, (_, i) => ({...row('new-' + i, 'Recent ' + i), productEntitlementId: 'parent-new-' + i}))].reverse();
  const children = rows.map(r => child(r.id, r.title, r.type));
  const f = fixture({rows, children, groupIds: [...new Set(rows.map(r => r.productEntitlementId))]});
  await sync(f, 'full'); await age(f, 30);
  children.find(c => c.id === 'tier').redeemedAt = '2026-12-01T02:35:00.000Z';
  const view = await sync(f, 'refresh');
  assert.equal(view.reminders.targets, 1); assert.equal(view.reminders.refreshed, 2);
  assert.equal(obs(f, 'tier').eligibility.redeemedAt.state, 'date');
  assert.equal(obs(f, 'trial').eligibility.redeemedAt.state, 'none');
  const {B} = load(), rows2 = B.keyReminders({...f.stored, libraryEntitlements: f.stored.libraryEntitlements});
  assert.deepEqual(copy(rows2.filter(r => !r.title.startsWith('Recent')).map(r => [r.title, r.status])), [['Synthetic 30-day trial offer', 'unrevealed']]);
});

test('targets: the active account only, pending keys only, expired keys and DRM-free files never', async () => {
  const f = library(3);
  await sync(f, 'full'); await age(f, 30);
  const s = copy(scope(f));
  s.observations[0].eligibility.expired = true;
  s.observations[1].eligibility.redeemedAt = {state: 'unknown', value: null};
  s.observations.push({...copy(s.observations[2]), nativeId: 'drm', namespace: 'download_drm_free', parentId: 'parent-drm'});
  assert.deepEqual(copy(f.E.reminderTargets(s).map(t => t.parentId).sort()), ['parent-1', 'parent-2']);
  assert.equal((await f.store('entitlementReminderTargets', {scope: {principalId: 'principal-B', userId: 'hub-A'}, limit: 20})).length, 0);
  assert.equal(f.E.reminderTargets(scope(f), {}, {after: 40 * DAY}).length, 0, 'nothing is revisited before it is due');
});

// ------------------------------------------------------------ reminders saved by the retired importer
const order = (key, name, titles) => titles.map(title => ({title, kind: 'game', source: 'humble', purchaseKey: key, sourceBundle: name, purchasedAt: '2026-07-18T00:00:00.000Z'}));
const legacyReminder = (title, fields = {}) => ({id: 'K1\u0000' + title, purchaseKey: 'K1', title, sourceBundle: 'Synthetic Comics Bundle', keyType: 'DC Comics', status: 'unrevealed', directRedeem: false, isExpired: false,
  checkedAt: '2026-10-31T03:05:40.116Z', expiresAt: '2027-07-19T06:59:00', ...fields});
function reported({tierRedeemed, observedAt = '2026-12-19T12:00:00.000Z'} = {}) {
  const {E, B} = load();
  const at = o => E.observation({...o, observedAt, firstObservedAt: observedAt});
  const tier = at({...nativeObservation(E, {id: 1, parent: 100, title: 'Synthetic Comics - $18 Tier', parentTitle: 'Synthetic Comics Bundle', namespace: 'generic'}),
    eligibility: {...nativeObservation(E, {id: 1, parent: 100, title: 'x', namespace: 'generic'}).eligibility, redeemedAt: tierRedeemed ? {state: 'date', value: '2026-12-01T02:35:00.000Z'} : {state: 'none', value: null}}});
  const trial = at(nativeObservation(E, {id: 2, parent: 100, title: 'Synthetic 30-day trial offer', parentTitle: 'Synthetic Comics Bundle', namespace: 'generic'}));
  const state = {humbleAccountId: ACCOUNT, humbleProfileLabel: 'Main', libraryItems: order('K1', 'Synthetic Comics Bundle', ['Synthetic Comics - $18 Tier', 'Synthetic 30-day trial offer']),
    purchaseSummaries: [{purchaseKey: 'K1', sourceBundle: 'Synthetic Comics Bundle', purchasedAt: '2026-07-18T00:00:00.000Z', itemCount: 2}],
    libraryEntitlements: entitlements([tier, trial]), keyReminders: [legacyReminder('Synthetic Comics - $18 Tier'), legacyReminder('Synthetic 30-day trial offer', {expiresAt: '2027-01-01T07:59:00'})]};
  const model = B.buildGroups({items: state.libraryItems, purchaseSummaries: state.purchaseSummaries, libraryEntitlements: state.libraryEntitlements, humbleAccountId: ACCOUNT});
  return {E, B, state, groups: B.reconcile(model.groups).groups};
}

test('an imported reminder is resolved when Humble’s newer Library answer lists the key as revealed', () => {
  const {B, state, groups} = reported({tierRedeemed: true}), now = Date.parse('2026-12-19T13:00:00Z');
  const rows = B.unifiedKeyReminders(state, groups, {}, now);
  assert.deepEqual(copy(rows.map(r => [r.title, r.status])), [['Synthetic 30-day trial offer', 'unrevealed']], 'the trial offer in the same purchase remains');
  const evidence = [...B.legacyReminderEvidence(state, groups).values()];
  assert.deepEqual(copy(evidence.map(e => e.keyStatus).sort()), ['revealed', 'unrevealed']);
  assert.ok(evidence.every(e => e.checkedAt === '2026-12-19T12:00:00.000Z'));
  assert.doesNotMatch(JSON.stringify(rows), /activat/i, 'revealing on Humble never claims activation elsewhere');
});

test('older or missing Library evidence never overrides an imported reminder', () => {
  const old = reported({tierRedeemed: true, observedAt: '2026-10-01T00:00:00.000Z'});
  assert.equal(old.B.legacyReminderEvidence(old.state, old.groups).size, 0);
  assert.deepEqual(copy(old.B.unifiedKeyReminders(old.state, old.groups, {}, Date.parse('2026-12-19T13:00:00Z')).map(r => r.title).sort()), ['Synthetic 30-day trial offer', 'Synthetic Comics - $18 Tier']);
  const none = reported({tierRedeemed: true});
  assert.equal(none.B.legacyReminderEvidence({...none.state, libraryEntitlements: null}, none.groups).size, 0);
  assert.equal(none.B.legacyReminderEvidence({...none.state, humbleAccountId: '22222222-2222-4222-8222-222222222222'}, none.groups).size, 0, 'another account’s Library is never evidence');
});

test('review decisions stay attached: a dismissed reminder stays dismissed while its status is unchanged', () => {
  const {B, state, groups} = reported({tierRedeemed: false}), now = Date.parse('2026-12-19T13:00:00Z');
  const trial = B.unifiedKeyReminders(state, groups, {}, now).find(r => r.title === 'Synthetic 30-day trial offer');
  const reviews = Object.fromEntries(trial.targets.map(t => [t.ref, {action: 'dismissed', basis: t.basis, updatedAt: '2026-12-02T00:00:00.000Z'}]));
  assert.equal(B.unifiedKeyReminders(state, groups, reviews, now).find(r => r.title === 'Synthetic 30-day trial offer').reviewState, 'dismissed');
});

test('Galactic Library receives Humble’s newer status for an imported reminder, not the stale one', async () => {
  const {state} = reported({tierRedeemed: true});
  const context = vm.createContext({console, Intl, Date, URL, TextEncoder, crypto: globalThis.crypto});
  context.globalThis = context;
  for (const file of ['library-entitlements.js', 'shared.js', 'library-browser.js', 'entitlement-share.js']) vm.runInContext(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'), context, {filename: file});
  const salt = '33333333-3333-4333-8333-333333333333';
  const feed = await context.HumbleEntitlements.project(copy(state), salt);
  const byStatus = Object.fromEntries(feed.entries.map(e => [e.title, [e.keyStatus, e.checkedAt]]));
  assert.deepEqual(byStatus['Synthetic Comics - $18 Tier'], ['revealed', '2026-12-19T12:00:00.000Z']);
  assert.deepEqual(byStatus['Synthetic 30-day trial offer'], ['unrevealed', '2026-12-19T12:00:00.000Z']);
  assert.ok(feed.entries.every(e => e.activationStatus === 'unknown'));
  // Without newer evidence the stored reminder is sent as before.
  const plain = await context.HumbleEntitlements.project(copy({...state, libraryEntitlements: null}), salt);
  assert.deepEqual(plain.entries.find(e => e.title === 'Synthetic Comics - $18 Tier').keyStatus, 'unrevealed');
});

test('Galactic Library also receives the newer status for a title’s key evidence saved by the importer', async () => {
  const {state} = reported({tierRedeemed: true});
  // As the reported library: the importer saved the key's evidence on the title record, checked 31 Oct.
  for (const item of state.libraryItems) Object.assign(item, {entitlement: 'third-party-key', keyType: 'DC Comics', keyStatus: 'unrevealed', keyCheckedAt: '2026-10-31T03:05:40.116Z', expiresAt: '2027-07-19T06:59:00.000Z'});
  const context = vm.createContext({console, Intl, Date, URL, TextEncoder, crypto: globalThis.crypto});
  context.globalThis = context;
  for (const file of ['library-entitlements.js', 'shared.js', 'library-browser.js', 'entitlement-share.js']) vm.runInContext(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'), context, {filename: file});
  const salt = '33333333-3333-4333-8333-333333333333', feed = await context.HumbleEntitlements.project(copy(state), salt);
  const byTitle = Object.fromEntries(feed.entries.map(e => [e.title, [e.keyStatus, e.checkedAt]]));
  assert.equal(feed.entries.length, 2, 'one entry per key, as before');
  assert.deepEqual(byTitle['Synthetic Comics - $18 Tier'], ['revealed', '2026-12-19T12:00:00.000Z']);
  assert.deepEqual(byTitle['Synthetic 30-day trial offer'], ['unrevealed', '2026-12-19T12:00:00.000Z']);
});

// ------------------------------------------------------------ acceptance: scheduling, concurrency, matching
const failing = (f, parents) => async (path, init) => parents.has(path.split('/').pop()) ? {ok: false, status: 503, headers: {get: () => 'text/html'}, text: async () => ''} : f.fetcher(path, init);
const since = (f, ms) => scope(f).observations.filter(o => Date.now() - Date.parse(o.observedAt) < ms).map(o => o.parentId);

test('more than 20 due purchases with persistent failures: every readable purchase is reached, failures wait out the cooldown', async () => {
  const f = library(35);
  await sync(f, 'full'); await age(f, 30);
  const broken = new Set(['parent-20', 'parent-25', 'parent-30', 'parent-34']), fetcher = failing(f, broken), offered = [];
  for (let n = 0; n < 4; n++) { const v = await sync(f, 'refresh', fetcher); offered.push(v.reminders?.targets ?? 0); }
  assert.deepEqual(offered, [20, 10, 0, 0], 'one bounded batch per check, then nothing due');
  const fresh = new Set(since(f, 60000));
  for (let i = 0; i < 35; i++) assert.equal(fresh.has('parent-' + i), !broken.has('parent-' + i), 'parent-' + i);
  // After the cooldown only the purchases that could not be read are due again; their saved evidence is unchanged until then.
  const st = copy(f.stored.hclReminderRevisit); for (const k of Object.keys(st.attempted)) st.attempted[k] = new Date(Date.now() - 3 * 3600000).toISOString();
  await f.area.set({hclReminderRevisit: st});
  const again = await sync(f, 'refresh');
  assert.equal(again.reminders.targets, broken.size); assert.equal(again.reminders.failed, 0);
  assert.equal(since(f, 60000).length, 35);
});

test('a key recheck never interrupts a sync running in another tab', async () => {
  const f = library(8);
  await sync(f, 'full'); await age(f, 30);
  const sc = {principalId: scope(f).principalId, userId: scope(f).userId};
  await f.area.set({hclLibraryEntitlementLease: {id: 'lease-other', syncId: 'sync-other', tabId: 99}});
  assert.equal((await f.store('entitlementReminderTargets', {scope: sc, limit: 20})).length, 0);
  assert.equal(f.stored.hclReminderRevisit, undefined, 'nothing is marked as attempted');
  await assert.rejects(f.store('entitlementBegin', {scope: sc, confirmed: true, revisit: true}), /another tab/);
  await f.area.set({hclLibraryEntitlementLease: null, hclLibraryEntitlementControl: {token: 'batch-other', tabId: 99, startedAt: new Date().toISOString()}});
  await assert.rejects(f.store('entitlementBegin', {scope: sc, confirmed: true, revisit: true}), /another tab/);
  assert.equal(f.stored.hclLibraryEntitlementControl.token, 'batch-other', 'the other batch keeps its slot');
});

test('pausing during the recheck keeps what was read; a backup restore during it saves nothing from it', async () => {
  const f = library(9);
  await sync(f, 'full'); await age(f, 30);
  const s = runner(f);
  s.subscribe(v => { if (v.phase === 'reminders' && v.reminders?.read === 2) s.pause(); });
  await s.start({mode: 'refresh', context: await f.store('entitlementContext'), confirmed: true});
  assert.equal(s.view.reminders.stopped, true); assert.equal(s.view.reminders.refreshed, 2);
  assert.equal(since(f, 60000).length, 5 + 2);
  const g = library(9);
  await sync(g, 'full'); await age(g, 30);
  const before = copy(scope(g).observations), r = runner(g);
  let restored = false;
  r.subscribe(v => { if (!restored && v.phase === 'reminders' && v.reminders?.read === 1) { restored = true; g.store('replace', g.H.restoreBackupState(g.H.createLibraryBackup(g.stored))); } });
  await r.start({mode: 'refresh', context: await g.store('entitlementContext'), confirmed: true});
  assert.ok(r.view.reminders.error, 'the recheck stops');
  for (const id of ['key-5', 'key-6', 'key-7', 'key-8']) assert.equal(obs(g, id)?.observedAt, before.find(o => o.nativeId === id).observedAt, id);
});

function purchaseWith(titlesWithRedemption, legacyTitles = Object.keys(titlesWithRedemption), {observedAt = '2026-12-19T12:00:00.000Z', namespace = 'steam', keyType = 'Steam'} = {}) {
  const {E, B} = load();
  let n = 10;
  const native = Object.entries(titlesWithRedemption).flatMap(([title, redeemed]) => [].concat(redeemed).map(r => {
    const o = nativeObservation(E, {id: n++, parent: 200, title, parentTitle: 'Synthetic Game Bundle', namespace});
    return E.observation({...o, observedAt, firstObservedAt: observedAt, eligibility: {...o.eligibility, ...(r === 'expired' ? {expired: true} : {}), redeemedAt: r === 'revealed' ? {state: 'date', value: '2026-12-01T00:00:00.000Z'} : {state: 'none', value: null}}});
  }));
  const titles = [...new Set(Object.keys(titlesWithRedemption))];
  const state = {humbleAccountId: ACCOUNT, humbleProfileLabel: 'Main', libraryItems: titles.map(title => ({title, kind: 'game', source: 'humble', purchaseKey: 'K2', sourceBundle: 'Synthetic Game Bundle', purchasedAt: '2026-07-18T00:00:00.000Z'})),
    purchaseSummaries: [{purchaseKey: 'K2', sourceBundle: 'Synthetic Game Bundle', purchasedAt: '2026-07-18T00:00:00.000Z', itemCount: titles.length}], libraryEntitlements: entitlements(native),
    keyReminders: legacyTitles.map((title, i) => ({id: 'K2\u0000' + title + '\u0000' + i, purchaseKey: 'K2', title, sourceBundle: 'Synthetic Game Bundle', keyType, status: 'unrevealed', directRedeem: false, isExpired: false, checkedAt: '2026-10-31T00:00:00.000Z'}))};
  const model = B.buildGroups({items: state.libraryItems, purchaseSummaries: state.purchaseSummaries, libraryEntitlements: state.libraryEntitlements, humbleAccountId: ACCOUNT});
  return {B, state, groups: B.reconcile(model.groups).groups};
}
const now = Date.parse('2026-12-19T13:00:00Z');

test('similar keys in one purchase are matched one to one: only the revealed tier is resolved', () => {
  const {B, state, groups} = purchaseWith({'Synthetic Game - $10 Tier': 'unrevealed', 'Synthetic Game - $18 Tier': 'revealed', 'Synthetic Game Soundtrack': 'unrevealed'});
  assert.deepEqual(copy(B.unifiedKeyReminders(state, groups, {}, now).map(r => r.title).sort()), ['Synthetic Game - $10 Tier', 'Synthetic Game Soundtrack']);
  assert.deepEqual(copy([...B.legacyReminderEvidence(state, groups).values()].map(e => e.keyStatus).sort()), ['revealed', 'unrevealed', 'unrevealed']);
});

test('two copies of one key in a purchase cannot be told apart: the imported reminders keep their saved status', () => {
  const {B, state, groups} = purchaseWith({'Synthetic Game': ['revealed', 'unrevealed']}, ['Synthetic Game', 'Synthetic Game']);
  assert.equal(B.legacyReminderEvidence(state, groups).size, 0, 'no guess between identical copies');
  const imported = B.unifiedKeyReminders(state, groups, {}, now).filter(r => !r.native);
  assert.deepEqual(copy(imported.map(r => [r.status, r.checkedAt])), [['unrevealed', '2026-10-31T00:00:00.000Z'], ['unrevealed', '2026-10-31T00:00:00.000Z']]);
});

test('expired, snoozed and unmatched imported reminders are kept as decided', () => {
  const {B, state, groups} = purchaseWith({'Synthetic Expired Key': 'expired', 'Synthetic Pending Key': 'unrevealed'}, ['Synthetic Expired Key', 'Synthetic Pending Key', 'Synthetic Key Not In Library']);
  const rows = B.unifiedKeyReminders(state, groups, {}, now), byTitle = Object.fromEntries(rows.map(r => [r.title, r]));
  assert.equal(byTitle['Synthetic Expired Key'].expired, true, 'an expired key stays listed as expired');
  assert.equal(byTitle['Synthetic Key Not In Library'].checkedAt, '2026-10-31T00:00:00.000Z', 'unmatched evidence is kept unchanged');
  const snooze = Object.fromEntries(byTitle['Synthetic Pending Key'].targets.map(t => [t.ref, {action: 'snoozed', basis: t.basis, until: '2027-01-01T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z'}]));
  const unmatched = Object.fromEntries(byTitle['Synthetic Key Not In Library'].targets.map(t => [t.ref, {action: 'dismissed', basis: t.basis, updatedAt: '2026-12-18T00:00:00.000Z'}]));
  const reviewed = Object.fromEntries(B.unifiedKeyReminders(state, groups, {...snooze, ...unmatched}, now).map(r => [r.title, r.reviewState]));
  assert.equal(reviewed['Synthetic Pending Key'], 'snoozed'); assert.equal(reviewed['Synthetic Key Not In Library'], 'dismissed');
});

test('Galactic Library: unmatched imported reminders are sent unchanged, and no entry claims activation', async () => {
  const {state} = purchaseWith({'Synthetic Game - $18 Tier': 'revealed'}, ['Synthetic Game - $18 Tier', 'Synthetic Key Not In Library']);
  const context = vm.createContext({console, Intl, Date, URL, TextEncoder, crypto: globalThis.crypto});
  context.globalThis = context;
  for (const file of ['library-entitlements.js', 'shared.js', 'library-browser.js', 'entitlement-share.js']) vm.runInContext(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'), context, {filename: file});
  const feed = await context.HumbleEntitlements.project(copy(state), '33333333-3333-4333-8333-333333333333');
  const byTitle = Object.fromEntries(feed.entries.map(e => [e.title, e]));
  assert.equal(byTitle['Synthetic Game - $18 Tier'].keyStatus, 'revealed');
  assert.deepEqual([byTitle['Synthetic Key Not In Library'].keyStatus, byTitle['Synthetic Key Not In Library'].checkedAt], ['unrevealed', '2026-10-31T00:00:00.000Z']);
  assert.ok(feed.entries.every(e => e.activationStatus === 'unknown'));
});
