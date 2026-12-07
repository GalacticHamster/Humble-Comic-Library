// The checksum worker and the verifier pool, run in Node with scripted files and workers: only a
// completed read of the whole file produces digests; cancellation, read failures and short reads
// never do, and a failing worker never stalls the remaining files.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {createHash} from 'node:crypto';
import {load, settle} from './download-fixture.mjs';

const source = name => fs.readFileSync(new URL('../' + name, import.meta.url), 'utf8');
// A worker global scope: importScripts, postMessage and onmessage.
function worker() {
  const posted = [], context = vm.createContext({ console, TextEncoder, TextDecoder, Uint8Array, DataView, ArrayBuffer, Set, Map, Error });
  context.globalThis = context; context.self = context;
  context.importScripts = (...files) => { for (const f of files) vm.runInContext(source(f), context, { filename: f }); };
  context.postMessage = m => posted.push(m);
  vm.runInContext(source('download-verify-worker.js'), context, { filename: 'download-verify-worker.js' });
  return { send: data => context.onmessage({ data }), posted, results: id => posted.filter(m => m.type === 'result' && (id === undefined || m.id === id)) };
}
// A File-like object over bytes. read(start, end) may be replaced to fail or pause.
function file(bytes, { read } = {}) {
  return { size: bytes.length, slice: (a, b) => ({ arrayBuffer: async () => read ? read(a, b) : bytes.slice(a, b).buffer }) };
}
const data = n => Uint8Array.from({ length: n }, (_, i) => (i * 31 + (i >> 9)) & 255);
const MiB = 1024 * 1024;

test('a complete read gives both digests and the first bytes', async () => {
  const w = worker(), bytes = data(17 * MiB + 17);
  await w.send({ op: 'verify', id: 1, file: file(bytes), algorithms: ['md5', 'sha1', 'crc32'], head: 64 });
  const [r] = w.results(1);
  assert.equal(r.status, 'complete'); assert.equal(r.bytes, bytes.length);
  assert.deepEqual({ ...r.digests }, { md5: createHash('md5').update(bytes).digest('hex'), sha1: createHash('sha1').update(bytes).digest('hex') });
  assert.deepEqual([...r.head], [...bytes.slice(0, 64)]);
  assert(w.posted.some(m => m.type === 'progress'), 'progress reported');
});

test('a cancelled read gives no digest', async () => {
  let release; const gate = new Promise(r => { release = r; });
  const bytes = data(12 * MiB), w = worker();
  const running = w.send({ op: 'verify', id: 7, file: file(bytes, { read: async (a, b) => { if (a > 0) await gate; return bytes.slice(a, b).buffer; } }), algorithms: ['md5'] });
  await settle(); w.send({ op: 'cancel', id: 7 }); release(); await running;
  const [r] = w.results(7);
  assert.equal(r.status, 'cancelled'); assert.equal(r.digests, undefined); assert(r.bytes < bytes.length);
});

test('a cancel that arrives after the file finished does not affect later work', async () => {
  const w = worker(), bytes = data(1000);
  await w.send({ op: 'verify', id: 3, file: file(bytes), algorithms: ['md5'] });
  w.send({ op: 'cancel', id: 3 });
  await w.send({ op: 'verify', id: 3, file: file(bytes), algorithms: ['md5'] });
  assert.deepEqual(w.results(3).map(r => r.status), ['complete', 'complete']);
});

test('read failures and short reads give no digest', async () => {
  const bytes = data(6 * MiB), cases = [
    ['NotReadableError', async () => { throw Object.assign(new Error('changed'), { name: 'NotReadableError' }); }, 'changed'],
    ['NotFoundError', async () => { throw Object.assign(new Error('gone'), { name: 'NotFoundError' }); }, 'changed'],
    ['other error', async () => { throw new TypeError('boom'); }, 'unreadable'],
    ['short read', async (a, b) => bytes.slice(a, b - 1).buffer, 'changed'],
    ['failure in the last slice', async (a, b) => { if (b === bytes.length) throw Object.assign(new Error('x'), { name: 'NotReadableError' }); return bytes.slice(a, b).buffer; }, 'changed']];
  for (const [name, read, status] of cases) {
    const w = worker();
    await w.send({ op: 'verify', id: 1, file: file(bytes, { read }), algorithms: ['md5', 'sha1'] });
    const [r] = w.results(1);
    assert.equal(r.status, status, name); assert.equal(r.digests, undefined, name);
  }
});

// The pool, with scripted workers.
function pool({ failFirst = false } = {}) {
  const created = [];
  class FakeWorker {
    constructor() { this.n = created.length; created.push(this); this.terminated = false; }
    postMessage(m) {
      if (m.op !== 'verify') return;
      queueMicrotask(() => {
        if (failFirst && this.n === 0) { this.onerror?.({ preventDefault() {} }); return; }
        this.onmessage({ data: { id: m.id, type: 'result', status: 'complete', bytes: m.file.size, digests: { md5: 'x' } } });
      });
    }
    terminate() { this.terminated = true; }
  }
  return { A: load(['download-backup-access.js'], { Worker: FakeWorker, queueMicrotask, DOMException }).LibraryBackupAccess, created };
}

test('a worker that fails resolves its file as unreadable and the others continue', async () => {
  const { A, created } = pool({ failFirst: true }), v = A.verifier({ workers: 2 });
  const results = await Promise.race([Promise.all(Array.from({ length: 6 }, (_, i) => v.verify({ size: i }, ['md5']))), new Promise(r => setTimeout(() => r('stalled'), 2000))]);
  assert.notEqual(results, 'stalled', 'the remaining files were hashed');
  assert.equal(results.filter(r => r.status === 'unreadable').length, 1);
  assert.equal(results.filter(r => r.status === 'complete').length, 5);
  assert(created[0].terminated, 'the failed worker was stopped');
});

test('when every worker fails, waiting files are resolved as unreadable', async () => {
  const { A } = pool({ failFirst: true }), v = A.verifier({ workers: 1 });
  const results = await Promise.race([Promise.all([1, 2, 3].map(i => v.verify({ size: i }, ['md5']))), new Promise(r => setTimeout(() => r('stalled'), 2000))]);
  assert.notEqual(results, 'stalled');
  assert.deepEqual(results.map(r => r.status), ['unreadable', 'unreadable', 'unreadable']);
});
