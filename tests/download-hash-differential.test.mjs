// Differential tests of the bundled MD5 and SHA-1 against Node's crypto module: deterministic
// pseudo-random inputs (the seed is printed with every failure), block and padding boundaries, the
// worker slice boundary, and arbitrary update splits. Large cumulative lengths (512 MiB, 2 GiB,
// 4 GiB) are checked by tests/download-hash-large.mjs, which streams for longer than a unit test.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {load} from './download-fixture.mjs';

const Hs = load(['download-hash.js']).LibraryDownloadHash;
const ALGORITHMS = ['md5', 'sha1'];
const SEED = Number(process.env.HCL_HASH_SEED ?? 0x5eed2026) >>> 0;
// mulberry32: small, deterministic, good enough to vary contents and split points.
function prng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const bytesOf = (random, n) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (random() * 256) | 0; return b; };
const reference = (alg, data) => createHash(alg).update(data).digest('hex');
// Hashes data split at the given cut points; each piece is a view into a larger buffer at an odd
// offset, as worker slices and Blob reads may be.
function ours(alg, data, cuts = []) {
  const h = Hs.create(alg); let at = 0;
  for (const cut of [...cuts, data.length]) {
    const piece = data.subarray(at, cut), padded = new Uint8Array(piece.length + 3); padded.set(piece, 3);
    h.update(padded.subarray(3)); at = cut;
  }
  return h.digest();
}
const randomCuts = (random, length, count) => [...new Set(Array.from({ length: count }, () => Math.floor(random() * (length + 1))))].sort((a, b) => a - b);
const where = extra => `seed 0x${SEED.toString(16)} ${extra}`;

test('fixed inputs: empty, one byte, zeros, repeated patterns, every byte value, non-ASCII text', () => {
  const allBytes = Uint8Array.from({ length: 256 }, (_, i) => i);
  const cases = {
    empty: new Uint8Array(0), oneByte: Uint8Array.of(0x61), oneZero: Uint8Array.of(0), oneFF: Uint8Array.of(0xff),
    zeros1MiB: new Uint8Array(1 << 20), ff4097: new Uint8Array(4097).fill(0xff),
    pattern: Uint8Array.from({ length: 100003 }, (_, i) => [0xde, 0xad, 0xbe, 0xef][i % 4]),
    allBytes, allBytesTwice: Uint8Array.from({ length: 512 }, (_, i) => i & 255), allBytesReversed: allBytes.slice().reverse(),
    text: new TextEncoder().encode('Bücher · コミック · Ελληνικά · emoji 📚 · ' + 'ä'.repeat(70))
  };
  for (const [name, data] of Object.entries(cases)) for (const alg of ALGORITHMS) assert.equal(ours(alg, data), reference(alg, data), `${alg} ${name}`);
});

test('every length from 0 to 300 bytes and around the padding boundary, whole and byte by byte', () => {
  const random = prng(SEED ^ 1), data = bytesOf(random, 300);
  for (let n = 0; n <= 300; n++) for (const alg of ALGORITHMS) {
    const slice = data.subarray(0, n), want = reference(alg, slice);
    assert.equal(ours(alg, slice), want, where(`${alg} length ${n}`));
    if (n <= 140) assert.equal(ours(alg, slice, Array.from({ length: n }, (_, i) => i)), want, where(`${alg} length ${n} one byte at a time`));
  }
});

test('lengths around block multiples, the 56-byte padding limit and the 4 MiB worker slice', () => {
  const random = prng(SEED ^ 2), SLICE = 4 * 1024 * 1024, data = bytesOf(random, 2 * SLICE + 130);
  const lengths = [55, 56, 57, 63, 64, 65, 119, 120, 121, 127, 128, 129, 1023, 1024, 1025, 65535, 65536, 65537,
    SLICE - 65, SLICE - 64, SLICE - 9, SLICE - 8, SLICE - 1, SLICE, SLICE + 1, SLICE + 55, SLICE + 56, SLICE + 64, 2 * SLICE, 2 * SLICE + 130];
  for (const n of lengths) for (const alg of ALGORITHMS) {
    const slice = data.subarray(0, n), want = reference(alg, slice);
    // As the worker reads: whole 4 MiB slices and an uneven final slice.
    const workerCuts = []; for (let c = SLICE; c < n; c += SLICE) workerCuts.push(c);
    assert.equal(ours(alg, slice), want, where(`${alg} length ${n}`));
    assert.equal(ours(alg, slice, workerCuts), want, where(`${alg} length ${n} in worker slices`));
  }
});

test('random contents, random lengths and random update splits agree with a single update', () => {
  const random = prng(SEED ^ 3);
  for (let round = 0; round < 400; round++) {
    const length = round < 300 ? Math.floor(random() * 5000) : Math.floor(random() * 300000), data = bytesOf(random, length);
    const cuts = randomCuts(random, length, 1 + Math.floor(random() * 40));
    for (const alg of ALGORITHMS) {
      const want = reference(alg, data);
      assert.equal(ours(alg, data), want, where(`round ${round} ${alg} length ${length}`));
      assert.equal(ours(alg, data, cuts), want, where(`round ${round} ${alg} length ${length} cuts ${cuts.slice(0, 8).join(',')}…`));
    }
  }
});

test('very small chunks: 1 to 7 bytes per update over 20 KiB', () => {
  const random = prng(SEED ^ 4), data = bytesOf(random, 20 * 1024 + 13), cuts = [];
  for (let at = 0; at < data.length;) { at += 1 + Math.floor(random() * 7); if (at < data.length) cuts.push(at); }
  for (const alg of ALGORITHMS) assert.equal(ours(alg, data, cuts), reference(alg, data), where(alg));
});

test('a 64 MiB stream in uneven chunks agrees with an incremental reference', () => {
  const random = prng(SEED ^ 5), block = bytesOf(random, 1 << 20), total = 64 * 1024 * 1024 + 4099;
  const mine = Object.fromEntries(ALGORITHMS.map(a => [a, Hs.create(a)])), theirs = Object.fromEntries(ALGORITHMS.map(a => [a, createHash(a)]));
  for (let sent = 0; sent < total;) {
    const n = Math.min(total - sent, 1 + Math.floor(random() * block.length)), start = Math.floor(random() * (block.length - n + 1)), part = block.subarray(start, start + n);
    for (const a of ALGORITHMS) { mine[a].update(part); theirs[a].update(part); }
    sent += n;
  }
  for (const a of ALGORITHMS) assert.equal(mine[a].digest(), theirs[a].digest('hex'), where(a));
});

test('finishing is final: a second digest gives the same value and further updates are refused', () => {
  for (const alg of ALGORITHMS) {
    const h = Hs.create(alg).update(new TextEncoder().encode('abc')), first = h.digest();
    assert.equal(h.digest(), first, alg + ' repeated digest');
    assert.throws(() => h.update(new Uint8Array(1)), /finished/u, alg + ' update after digest');
  }
});

test('a copy continues independently of the original', () => {
  const random = prng(SEED ^ 6), a = bytesOf(random, 1000), b = bytesOf(random, 77), c = bytesOf(random, 3);
  for (const alg of ALGORITHMS) {
    const h = Hs.create(alg).update(a), copy = h.copy();
    h.update(b); copy.update(c);
    assert.equal(h.digest(), reference(alg, Buffer.concat([a, b])), alg + ' original');
    assert.equal(copy.digest(), reference(alg, Buffer.concat([a, c])), alg + ' copy');
  }
});

test('the MD5 round constants are the RFC 1321 table', () => {
  // floor(abs(sin(i + 1)) * 2^32), as published in RFC 1321 section 3.4.
  const rfc = [0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1, 0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391];
  assert.deepEqual([...Hs.MD5_CONSTANTS], rfc);
});
