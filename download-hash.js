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
  function blocks(processBlock, littleEndian) {
    const buffer = new Uint8Array(64), view = new DataView(buffer.buffer);
    let used = 0, length = 0, done = false;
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
        done = true;
        buffer[used++] = 0x80;
        if (used > 56) { buffer.fill(0, used); processBlock(view); used = 0; }
        buffer.fill(0, used);
        const bits = length * 8, high = Math.floor(bits / 0x100000000), low = bits >>> 0;
        if (littleEndian) { view.setUint32(56, low, true); view.setUint32(60, high, true); }
        else { view.setUint32(56, high, false); view.setUint32(60, low, false); }
        processBlock(view);
      },
      get length() { return length; }
    };
  }

  // ---------------------------------------------------------------- MD5
  const K = new Uint32Array(64).map((_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000));
  const R = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  function md5() {
    const h = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]), m = new Uint32Array(16);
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
    }, true);
    return {
      algorithm: 'md5', update(d) { b.update(d); return this; },
      digest() { b.finish(); const out = new DataView(new ArrayBuffer(16)); h.forEach((w, i) => out.setUint32(i * 4, w, true)); return Array.from(new Uint8Array(out.buffer), x => x.toString(16).padStart(2, '0')).join(''); }
    };
  }

  // ---------------------------------------------------------------- SHA-1
  function sha1() {
    const h = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]), w = new Uint32Array(80);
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
    }, false);
    return { algorithm: 'sha1', update(d) { b.update(d); return this; }, digest() { b.finish(); return hex(h); } };
  }

  const ALGORITHMS = Object.freeze({ md5, sha1 });
  const create = algorithm => { const f = ALGORITHMS[algorithm]; if (!f) throw Error('Unsupported checksum algorithm.'); return f(); };
  global.LibraryDownloadHash = Object.freeze({ md5, sha1, create, ALGORITHMS: Object.keys(ALGORITHMS) });
})(globalThis);
