// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
/* Incremental MD5 (RFC 1321) and SHA-1 (FIPS 180-4) for comparing local files with the checksums a
   provider publishes. Web Crypto offers no MD5 and no incremental SHA-1, so files are hashed here in
   bounded chunks. These algorithms are used only to recognize provider-published file contents,
   never for authentication or signatures. Works in pages, workers and Node. */
(function (global) {
  'use strict';
  const hex = words => Array.from(words, w => w.toString(16).padStart(8, '0')).join('');
  const rotl = (x, n) => (x << n) | (x >>> (32 - n));

  // A shared block buffer: bytes are gathered into 64-byte blocks; a 64-bit bit length is appended.
  function blocks(processBlock, littleEndian, from = null) {
    const buffer = new Uint8Array(64), view = new DataView(buffer.buffer);
    let used = 0, length = 0, done = false;
    if (from) { buffer.set(from.buffer); used = from.used; length = from.length; }
    return {
      update(data) {
        if (done) throw Error('Hash already finished.');
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        length += bytes.length;
        let i = 0;
        if (used) { const take = Math.min(64 - used, bytes.length); buffer.set(bytes.subarray(0, take), used); used += take; i = take; if (used === 64) { processBlock(view); used = 0; } }
        // Whole blocks straight from the input.
        if (i + 64 <= bytes.length) { const whole = new DataView(bytes.buffer, bytes.byteOffset); for (; i + 64 <= bytes.length; i += 64) processBlock(whole, i); }
        if (i < bytes.length) { buffer.set(bytes.subarray(i), 0); used = bytes.length - i; }
      },
      finish() {
        if (done) throw Error('Hash already finished.');
        done = true;
        buffer[used++] = 0x80;
        if (used > 56) { buffer.fill(0, used); processBlock(view); used = 0; }
        buffer.fill(0, used);
        const bits = length * 8, high = Math.floor(bits / 0x100000000), low = bits >>> 0;
        if (littleEndian) { view.setUint32(56, low, true); view.setUint32(60, high, true); }
        else { view.setUint32(56, high, false); view.setUint32(60, low, false); }
        processBlock(view);
      },
      get length() { return length; },
      state() { if (done) throw Error('Hash already finished.'); return { buffer: buffer.slice(), used, length }; }
    };
  }

  // ---------------------------------------------------------------- MD5
  // RFC 1321 section 3.4: floor(abs(sin(i + 1)) * 2^32), as a literal table because ECMAScript does
  // not specify the precision of Math.sin.
  const K = Uint32Array.of(0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1, 0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391);
  const R = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  function md5(from = null) {
    const h = from ? from.h.slice() : new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]), m = new Uint32Array(16);
    let result = null;
    const b = blocks((view, offset = 0) => {
      for (let i = 0; i < 16; i++) m[i] = view.getUint32(offset + i * 4, true);
      let a = h[0], bb = h[1], c = h[2], d = h[3];
      for (let i = 0; i < 64; i++) {
        let f, g;
        if (i < 16) { f = (bb & c) | (~bb & d); g = i; }
        else if (i < 32) { f = (d & bb) | (~d & c); g = (5 * i + 1) & 15; }
        else if (i < 48) { f = bb ^ c ^ d; g = (3 * i + 5) & 15; }
        else { f = c ^ (bb | ~d); g = (7 * i) & 15; }
        const t = d; d = c; c = bb;
        bb = (bb + rotl((a + f + K[i] + m[g]) | 0, R[(i >> 4) * 4 + (i & 3)])) | 0;
        a = t;
      }
      h[0] = (h[0] + a) | 0; h[1] = (h[1] + bb) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
    }, true, from?.blocks);
    return {
      algorithm: 'md5', update(d) { b.update(d); return this; },
      // The digest is computed once; asking again returns the same value.
      digest() { if (result === null) { b.finish(); const out = new DataView(new ArrayBuffer(16)); h.forEach((w, i) => out.setUint32(i * 4, w, true)); result = Array.from(new Uint8Array(out.buffer), x => x.toString(16).padStart(2, '0')).join(''); } return result; },
      copy() { return md5({ h, blocks: b.state() }); }
    };
  }

  // ---------------------------------------------------------------- SHA-1
  function sha1(from = null) {
    const h = from ? from.h.slice() : new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]), w = new Uint32Array(80);
    let result = null;
    const b = blocks((view, offset = 0) => {
      for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
      for (let i = 16; i < 80; i++) w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
      let a = h[0], bb = h[1], c = h[2], d = h[3], e = h[4];
      for (let i = 0; i < 80; i++) {
        const f = i < 20 ? (bb & c) | (~bb & d) : i < 40 ? bb ^ c ^ d : i < 60 ? (bb & c) | (bb & d) | (c & d) : bb ^ c ^ d;
        const k = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? 0x8f1bbcdc : 0xca62c1d6;
        const t = (rotl(a, 5) + f + e + k + w[i]) | 0;
        e = d; d = c; c = rotl(bb, 30); bb = a; a = t;
      }
      h[0] = (h[0] + a) | 0; h[1] = (h[1] + bb) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0; h[4] = (h[4] + e) | 0;
    }, false, from?.blocks);
    return { algorithm: 'sha1', update(d) { b.update(d); return this; }, digest() { if (result === null) { b.finish(); result = hex(h); } return result; }, copy() { return sha1({ h, blocks: b.state() }); } };
  }

  const ALGORITHMS = Object.freeze({ md5, sha1 });
  const create = algorithm => { const f = Object.hasOwn(ALGORITHMS, algorithm) ? ALGORITHMS[algorithm] : null; if (!f) throw Error('Unsupported checksum algorithm.'); return f(); };
  global.LibraryDownloadHash = Object.freeze({ md5: () => md5(), sha1: () => sha1(), create, ALGORITHMS: Object.keys(ALGORITHMS), MD5_CONSTANTS: Object.freeze([...K]) });
})(globalThis);
