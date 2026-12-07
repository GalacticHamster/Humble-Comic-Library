// Contract tests for LibraryDownloadStore backends. Plain script: runs in Node (memory backend)
// and in installed browsers (IndexedDB) with the same checks.
//   storeContract(make, S) -> list of passed check names; throws on the first failure.
//   make(): a fresh, empty database. S: the LibraryDownloadStore namespace.
globalThis.storeContract = async function storeContract(make, S) {
  const passed = [], ok = (cond, msg) => { if (!cond) throw Error('Store contract: ' + msg); };
  const same = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), `${msg}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
  const A = 'account-a', B = 'account-b';

  // Compound account-scoped keys: the same provider file key under two accounts is two records.
  let db = await make();
  await db.tx(['files'], 'readwrite', async t => {
    await t.put('files', { accountId: A, fileKey: 'humble:x:1', purchaseId: 'p1', v: 'a' });
    await t.put('files', { accountId: B, fileKey: 'humble:x:1', purchaseId: 'p1', v: 'b' });
  });
  same(await db.tx(['files'], 'readonly', t => t.get('files', [A, 'humble:x:1'])).then(r => r.v), 'a', 'account A record');
  same(await db.tx(['files'], 'readonly', t => t.get('files', [B, 'humble:x:1'])).then(r => r.v), 'b', 'account B record');
  same(await db.tx(['files'], 'readonly', t => t.count('files', { index: 'purchase', prefix: [A, 'p1'] })), 1, 'index prefix is account-scoped');
  passed.push('account-scoped compound keys keep overlapping provider identifiers apart');

  // Prefix queries are ordered, bounded and paginated.
  await db.tx(['queue'], 'readwrite', async t => {
    for (let i = 1; i <= 25; i++) await t.put('queue', { id: 'q' + i, accountId: i % 2 ? A : B, state: i % 3 ? 'queued' : 'completed', seq: i, sessionId: 's1', fileKey: 'f' + i, downloadId: null });
  });
  const firstPage = await db.tx(['queue'], 'readonly', t => t.query('queue', { index: 'state', prefix: [A, 'queued'], limit: 3 }));
  same(firstPage.map(r => r.seq), [1, 5, 7], 'first page in sequence order');
  const nextPage = await db.tx(['queue'], 'readonly', t => t.query('queue', { index: 'state', prefix: [A, 'queued'], after: 7, limit: 3 }));
  same(nextPage.map(r => r.seq), [11, 13, 17], 'next page after the last sequence');
  const last = await db.tx(['queue'], 'readonly', t => t.query('queue', { index: 'state', prefix: [A, 'queued'], reverse: true, limit: 2 }));
  same(last.map(r => r.seq), [25, 23], 'reverse order');
  same(await db.tx(['queue'], 'readonly', t => t.count('queue', { index: 'state', prefix: [B, 'completed'] })), 4, 'count by prefix');
  passed.push('indexed prefix queries are ordered, paginated and counted');

  // A unique index: one browser download ID belongs to one queue entry; missing values are not indexed.
  await db.tx(['queue'], 'readwrite', t => t.put('queue', { id: 'q1', accountId: A, state: 'downloading', seq: 1, sessionId: 's1', fileKey: 'f1', downloadId: 41 }));
  let refused = false;
  try { await db.tx(['queue'], 'readwrite', t => t.put('queue', { id: 'q3', accountId: A, state: 'downloading', seq: 3, sessionId: 's1', fileKey: 'f3', downloadId: 41 })); } catch { refused = true; }
  ok(refused, 'a second entry with the same download ID is refused');
  same((await db.tx(['queue'], 'readonly', t => t.get('queue', 'q3'))).downloadId, null, 'the refused write left the entry unchanged');
  same((await db.tx(['queue'], 'readonly', t => t.query('queue', { index: 'download', range: { lower: 41, upper: 41 } }))).map(r => r.id), ['q1'], 'lookup by download ID');
  passed.push('a browser download ID is unique to one queue entry');

  // Atomicity: an error inside a transaction discards every write it made.
  try {
    await db.tx(['queue', 'history'], 'readwrite', async t => {
      await t.put('history', { accountId: A, fileKey: 'f5', completedAt: 'x' });
      await t.put('queue', { id: 'q5', accountId: A, state: 'completed', seq: 5, sessionId: 's1', fileKey: 'f5', downloadId: null });
      throw Error('boom');
    });
  } catch {}
  ok(!(await db.tx(['history'], 'readonly', t => t.get('history', [A, 'f5']))), 'history write rolled back');
  same((await db.tx(['queue'], 'readonly', t => t.get('queue', 'q5'))).state, 'queued', 'queue write rolled back');
  passed.push('a failed transaction keeps none of its writes');

  // Concurrent read-modify-write transactions do not lose updates.
  await db.tx(['control'], 'readwrite', t => t.put('control', { key: 'counter', n: 0 }));
  await Promise.all(Array.from({ length: 20 }, () => db.tx(['control'], 'readwrite', async t => { const c = await t.get('control', 'counter'); await t.put('control', { key: 'counter', n: c.n + 1 }); })));
  same((await db.tx(['control'], 'readonly', t => t.get('control', 'counter'))).n, 20, 'no lost update');
  passed.push('overlapping read-modify-write transactions do not lose updates');

  // Deletes, and stores outside the transaction scope are refused.
  await db.tx(['queue'], 'readwrite', t => t.delete('queue', 'q2'));
  ok(!(await db.tx(['queue'], 'readonly', t => t.get('queue', 'q2'))), 'deleted');
  let outside = false;
  try { await db.tx(['queue'], 'readonly', t => t.get('history', [A, 'x'])); } catch { outside = true; }
  ok(outside, 'a store outside the transaction is refused');
  passed.push('deletes apply; stores outside a transaction are refused');
  await db.destroy();
  return passed;
};
// Browser only: a database created with the version 1 stores upgrades to the current version with
// its records intact and the newer stores added.
globalThis.storeUpgrade = async function storeUpgrade(S) {
  const name = 'upgrade-' + Date.now(), v1 = ['files', 'purchases', 'queue', 'attempts', 'history', 'sessions', 'policies', 'folders', 'control'];
  await new Promise((resolve, reject) => {
    const open = indexedDB.open(name, 1);
    open.onupgradeneeded = () => { for (const s of v1) { const def = S.SCHEMA[s], store = open.result.createObjectStore(s, { keyPath: def.keyPath }); for (const [i, idx] of Object.entries(def.indexes ?? {})) store.createIndex(i, idx.keyPath, { unique: Boolean(idx.unique) }); } };
    open.onsuccess = () => { const db = open.result, t = db.transaction(['history', 'control'], 'readwrite'); t.objectStore('history').put({ accountId: 'a', fileKey: 'f', completedAt: 'x' }); t.objectStore('control').put({ key: 'queue', seq: 7 }); t.oncomplete = () => { db.close(); resolve(); }; t.onerror = () => reject(t.error); };
    open.onerror = () => reject(open.error);
  });
  const db = await S.indexedDB(indexedDB, name);
  const kept = await db.tx(['history', 'control'], 'readonly', async t => [await t.get('history', ['a', 'f']), await t.get('control', 'queue')]);
  if (!kept[0] || kept[1]?.seq !== 7) throw Error('Store upgrade lost records');
  await db.tx(['locations', 'verifications', 'imports', 'checks'], 'readwrite', t => t.put('locations', { id: 'x', label: 'y' }));
  await db.destroy();
  return ['a version 1 database upgrades to version ' + S.VERSION + ' with its records kept and the new stores added'];
};
