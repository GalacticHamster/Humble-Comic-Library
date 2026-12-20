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
