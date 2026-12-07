import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {load} from './download-fixture.mjs';

const Hs = load(['download-hash.js']).LibraryDownloadHash;
const ascii = s => new TextEncoder().encode(s);
const hash = (alg, ...parts) => { const h = Hs.create(alg); for (const p of parts) h.update(p); return h.digest(); };

test('MD5 matches the RFC 1321 test suite', () => {
  for (const [input, digest] of [['', 'd41d8cd98f00b204e9800998ecf8427e'], ['a', '0cc175b9c0f1b6a831c399e269772661'], ['abc', '900150983cd24fb0d6963f7d28e17f72'],
    ['message digest', 'f96b697d7cb7938d525a2f31aaf161d0'], ['abcdefghijklmnopqrstuvwxyz', 'c3fcd3d76192e4007dfb496cca67e13b'],
    ['ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', 'd174ab98d277d9f5a5611c2c9f419d9f'],
    ['1234567890'.repeat(8), '57edf4a22be3c955ac49da2e2107b67a']]) assert.equal(hash('md5', ascii(input)), digest, JSON.stringify(input));
});
test('SHA-1 matches the FIPS 180 examples', () => {
  for (const [input, digest] of [['', 'da39a3ee5e6b4b0d3255bfef95601890afd80709'], ['abc', 'a9993e364706816aba3e25717850c26c9cd0d89d'],
    ['abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq', '84983e441c3bd26ebaae4aa1f95129e5e54670f1']]) assert.equal(hash('sha1', ascii(input)), digest, JSON.stringify(input));
  const million = Hs.sha1(); for (let i = 0; i < 1000; i++) million.update(ascii('a'.repeat(1000)));
  assert.equal(million.digest(), '34aa973cd4c4daa4f61eeb2bdbad27316534016f');
});
test('incremental hashing equals one-shot hashing at every chunk boundary, and matches Node', () => {
  const data = randomBytes(5000);
  for (const alg of ['md5', 'sha1']) {
    const expected = createHash(alg).update(data).digest('hex');
    for (const size of [1, 7, 55, 56, 63, 64, 65, 127, 128, 1000, 4999, 5000]) {
      const h = Hs.create(alg); for (let i = 0; i < data.length; i += size) h.update(data.subarray(i, i + size));
      assert.equal(h.digest(), expected, `${alg} chunk ${size}`);
    }
    // Lengths around the padding boundary.
    for (const n of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 121]) assert.equal(hash(alg, data.subarray(0, n)), createHash(alg).update(data.subarray(0, n)).digest('hex'), `${alg} length ${n}`);
  }
});
test('a finished hash refuses more data; unsupported algorithms are refused', () => {
  const h = Hs.md5(); h.update(ascii('x')); h.digest(); assert.throws(() => h.update(ascii('y')));
  assert.throws(() => Hs.create('sha256'));
});
