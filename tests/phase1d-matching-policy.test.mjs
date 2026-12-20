import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { fixture } from './matching-fixture.mjs';

function loadHb() {
  const ctx = vm.createContext({ globalThis: undefined, crypto: globalThis.crypto, URL, URLSearchParams, TextEncoder, TextDecoder, console });
  ctx.globalThis = ctx;
  const sharedSrc = fs.readFileSync(new URL('../shared.js', import.meta.url), 'utf8');
  for (const file of ['shared.js', 'collection-mappings.js', 'ownership.js', 'purchase-sync.js']) {
    vm.runInContext(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'), ctx, { filename: file });
  }
  return { ctx, sharedSrc };
}

test('Phase 1D S1: shared matching policy is version-stamped and matches reviewed digest', () => {
  const { ctx, sharedSrc } = loadHb();
  const policy = ctx.LibraryMatchingPolicy;
  const norm = sharedSrc.replace(/\r\n/g, '\n');
  const block = norm.slice(norm.indexOf('// BEGIN SHARED MATCHING POLICY'), norm.indexOf('// END SHARED MATCHING POLICY') + '// END SHARED MATCHING POLICY'.length);
  assert.equal(policy.POLICY_VERSION, '2026-12-19.1');
  assert.equal(policy.NORMALIZER_VERSION, 2);
  assert.equal(crypto.createHash('sha256').update(block).digest('hex'), 'f7304c4819a1d7759526c66eecd16b406e37c0da6305742fff8839da008f3c51');
});

test('Phase 1D S2: trademark stripping, surname particles, and subtitled dotted game acronyms', async () => {
  const { ctx } = loadHb();
  const policy = ctx.LibraryMatchingPolicy;

  // Trademark / service mark / registered / copyright stripped before NFKC.
  assert.equal(policy.presentationTitle('DOOM™', 'game'), policy.presentationTitle('Doom', 'game'));
  assert.equal(policy.presentationTitle('Hollow Knight™', 'game'), policy.presentationTitle('Hollow Knight', 'game'));
  assert.equal(policy.presentationTitle('Brand℠ App©', 'software'), policy.presentationTitle('Brand App', 'software'));
  assert.equal(policy.presentationTitle('TMNT', 'book'), 'tmnt');

  // Compound surname particles.
  assert.equal(policy.authorRelation(['Ursula K. Le Guin'], ['Ursula Le Guin']), 'variant');
  assert.equal(policy.authorRelation(['Ursula K. Le Guin'], ['Le Guin, Ursula K.']), 'same');
  assert.equal(policy.authorRelation(['Ursula K. Le Guin'], ['Ursula M. Le Guin']), 'different');
  assert.equal(policy.authorRelation(['Vincent van Gogh'], ['V. van Gogh']), 'variant');
  assert.equal(policy.authorRelation(['Ludwig von Mises'], ['L. von Mises']), 'variant');
  assert.equal(policy.authorRelation(['Gabriel de la Torre'], ['G. de la Torre']), 'variant');

  // Subtitled dotted game initialisms through HB's shipped bundle matcher.
  const stalker = await fixture([{ title: 'STALKER: Shadow of Chernobyl', ownership: 'owned' }], 'game', { title: 'S.T.A.L.K.E.R.: Shadow of Chernobyl' }).classify();
  assert.equal(stalker.match.state, 'owned');

  const fear2 = await fixture([{ title: 'FEAR 2: Project Origin', ownership: 'owned' }], 'game', { title: 'F.E.A.R. 2: Project Origin' }).classify();
  assert.equal(fear2.match.state, 'owned');

  // Trademark symbol through HB's shipped bundle matcher.
  const doom = await fixture([{ title: 'Doom', ownership: 'owned' }], 'game', { title: 'DOOM™' }).classify();
  assert.equal(doom.match.state, 'owned');
});

test('Phase 1D contract: MATCH_ITEMS v1 requests omit steamAppId and undocumented contradiction fields', () => {
  const { ctx } = loadHb();
  const req = ctx.HumbleOwnership.request({
    title: 'Example Game',
    kind: 'game',
    isbn: '9780306406157',
    steamAppId: '578080',
    externalIds: { steamAppId: '578080', isbn: '9780306406157' },
    publicationDate: '2016',
    developers: ['id Software'],
    narrators: ['Narrator'],
    abridgement: 'unabridged'
  });
  assert.deepEqual(Object.keys(req.identifiers ?? {}), ['isbn']);
  assert.equal(req.identifiers?.steamAppId, undefined);
  for (const forbidden of ['steamAppId', 'publicationDate', 'developers', 'directors', 'narrators', 'translators', 'abridgement', 'containsIssues']) {
    assert.equal(Object.hasOwn(req, forbidden), false, `v1 request must not include ${forbidden}`);
  }
});

test('Shared purchase-sync.js optional serialize hook is backward compatible when omitted', async () => {
  const { ctx } = loadHb();
  const store = {};
  const area = {
    async get(defaults) {
      const out = {};
      for (const [k, v] of Object.entries(defaults)) out[k] = Object.hasOwn(store, k) ? structuredClone(store[k]) : v;
      return out;
    },
    async set(updates) { Object.assign(store, structuredClone(updates)); }
  };
  const first = await ctx.GalacticPurchaseSync.sharingPreferences(area);
  assert.equal(first.humble, true);
  let serialized = 0;
  const allowed = await ctx.GalacticPurchaseSync.sharingAllowed(
    area,
    'humble',
    work => { serialized++; return work(); }
  );
  assert.equal(allowed, true);
  assert.equal(serialized, 1);
});
