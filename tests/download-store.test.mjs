import test from 'node:test';
import assert from 'node:assert/strict';
import {load} from './download-fixture.mjs';

const ctx = load(['download-store.js', 'tests/download-store-contract.js']), S = ctx.LibraryDownloadStore;

test('memory backend meets the store contract shared with installed IndexedDB checks', async () => {
  const passed = await ctx.storeContract(() => S.memory(), S);
  assert(passed.length >= 6, passed.join('; '));
});
test('key order follows IndexedDB: numbers, then strings, then arrays; arrays element by element', () => {
  const keys = [['a', 2], 'b', 3, ['a', 1, 'x'], 'a', ['a', 1], 1];
  assert.deepEqual([...keys].sort(S.cmp), [1, 3, 'a', 'b', ['a', 1], ['a', 1, 'x'], ['a', 2]]);
  assert.equal(S.validKey(['a', null]), false); assert.equal(S.validKey(['a', 1]), true);
});
test('a simulated write failure aborts the whole transaction', async () => {
  const db = S.memory();
  await db.tx(['control'], 'readwrite', t => t.put('control', {key: 'a', n: 1}));
  db.failNextPut(s => s === 'control');
  await assert.rejects(db.tx(['control', 'history'], 'readwrite', async t => { await t.put('history', {accountId: 'x', fileKey: 'f', completedAt: 'z'}); await t.put('control', {key: 'a', n: 2}); }));
  assert.equal((await db.tx(['control'], 'readonly', t => t.get('control', 'a'))).n, 1);
  assert.equal(await db.tx(['history'], 'readonly', t => t.get('history', ['x', 'f'])), undefined);
});
