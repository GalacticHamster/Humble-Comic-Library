import test from 'node:test';
import assert from 'node:assert/strict';
import {runInContext} from 'node:vm';
import {fixture} from './matching-fixture.mjs';

const original = 'Make Music, Change Lives', offer = `Holiday Encore 2026: ${original}`;
const order = (sourceBundle, purchaseKey = 'one', purchasedAt, fields) => ({sourceBundle, purchaseKey, purchasedAt, ...fields});
function match(title, purchases, kind = 'software', historical = []) {
  const {context} = fixture([], kind, {title: 'Fixture'});
  Object.assign(context, {title, purchases, kind, historical});
  return runInContext('encorePurchase(title, kind, libraryPurchaseModel({purchaseSummaries:purchases,historicalPurchaseSummaries:historical}).encore)', context);
}

test('exact Encore suffix names reuse the original import or active account’s purchase history', () => {
  for (const prefix of ['Holiday Encore 2026', 'Holiday Encore', 'Encore 2026', 'Encore']) {
    const tip = match(`${prefix}: Make Music, Change Lives`, [], 'software', [order(original, 'earlier', '2026-05-01')]);
    assert.match(tip, /Possible previous purchase: Make Music, Change Lives/);
    assert.match(tip, /Purchased .*2026/);
    assert.match(tip, /contents and tiers.*may differ/);
  }
  for (const kind of ['books', 'games', 'software']) assert.match(match(offer, [order(original)], kind), /Make Music, Change Lives/);
});

test('Encore does not erase subtitles, arbitrary prefixes or qualifiers', () => {
  for (const title of [original, 'December Promotion: ' + original, 'Encore Preview: ' + original, offer + ': Extended Edition', 'Encore: Music, Change Lives', 'Encore: Encore: ' + original]) {
    assert.equal(match(title, [order(original)]), null, title);
  }
  assert.equal(match(offer, [order('For Charity: ' + original)]), null);
  assert.equal(match(offer, [order('Humble Games Bundle: ' + original)]), null);
  assert.match(match('Encore: Workshop: Design Tools', [order('Workshop: Design Tools')]), /Workshop: Design Tools/);
});

test('repeat purchases report a date only when the newest recorded purchase can be identified', () => {
  const old = order(original, 'one', '2024-05-01', {pricePaid: 26, itemCount: 3}), recent = order(original, 'two', '2025-10-12', {pricePaid: 44, itemCount: 9});
  const tip = match(offer, [recent, old], 'software', [old]);
  assert.match(tip, /Most recent purchase .*2025/);
  assert.doesNotMatch(tip, /2024|26|44|Tier \d+/u, 'prices and counts are not past tiers');
  assert.doesNotMatch(match(offer, [order(original, 'unknown'), old]), /2024|Most recent purchase/u);
  assert.doesNotMatch(match(offer, [old, order(original, 'one', '2025-01-01')]), /2024|2025/u);
  assert.doesNotMatch(match(offer, [order(original, 'bad-date', '2026-02-31')]), /\nPurchased /u);
  assert.match(match(offer, [old], 'software', [old]), /\nPurchased .*2024/u, 'one saved order in two snapshots stays one purchase');
});

test('conflicting names and incompatible categories abstain and exact evidence wins', () => {
  assert.equal(match(offer, [order(original), order('An unrelated bundle')]), null);
  assert.equal(match(offer, [order('Humble Software Bundle: ' + original), order('Humble Games Bundle: ' + original, 'two')]), null);
  assert.equal(match(offer, [order(original), order(offer, 'current')]), null);
  assert.equal(match(offer, [order('Encore 2025: ' + original)]), null, 'a different promotion is not the original purchase');
});
