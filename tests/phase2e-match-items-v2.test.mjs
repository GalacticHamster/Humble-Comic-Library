// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
import test from 'node:test';
import assert from 'node:assert/strict';
import '../shared.js';
import '../collection-mappings.js';
import '../ownership.js';

const O = globalThis.HumbleOwnership;

test('Phase 2E: HB HumbleOwnership.request preserves exact v1 shape and includes verified attributes in v2 without inventing fields', () => {
  const item = {
    title: 'Prey',
    kind: 'game',
    developers: ['Human Head Studios'],
    publicationDate: '2006-07-11',
  };
  const v1 = O.request(item, [], null, { apiVersion: 1 });
  assert.equal(v1.title, 'Prey');
  assert.equal(v1.mediaType, 'game');
  assert.equal(Object.hasOwn(v1, 'attributes'), false, 'v1 request must not include v2 attributes');

  const v2 = O.request(item, [], null, { apiVersion: 2 });
  assert.deepEqual(v2.attributes, { developers: ['Human Head Studios'], publicationDate: '2006-07-11' });

  // Title-only item omits attributes cleanly (missing metadata stays neutral)
  const bareV2 = O.request({ title: 'Bare Game', kind: 'game' }, [], null, { apiVersion: 2 });
  assert.equal(Object.hasOwn(bareV2, 'attributes'), false);
});
