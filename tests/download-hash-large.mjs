// Large cumulative lengths for the bundled MD5 and SHA-1, against Node's crypto module:
//   node tests/download-hash-large.mjs [--out <file.json>]
// One deterministic stream runs past 4 GiB. Shortly before each boundary the hash state is copied
// and finished at lengths around it: 512 MiB (where a 32-bit bit-length counter overflows), 2 GiB
// (signed 32-bit byte arithmetic) and 4 GiB (a 32-bit byte counter). Only a 1 MiB buffer is kept in
// memory; nothing is written to disk. Takes about a minute.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {writeFile} from 'node:fs/promises';
import {load} from './download-fixture.mjs';

const Hs = load(['download-hash.js']).LibraryDownloadHash;
const outArg = process.argv.indexOf('--out'), OUT = outArg > 0 ? process.argv[outArg + 1] : null;
const MiB = 1024 * 1024, GiB = 1024 * MiB, BLOCK = MiB;
const BOUNDARIES = [512 * MiB, 2 * GiB, 4 * GiB], OFFSETS = [-1, 0, 1, 63];
// Deterministic contents: byte i of the stream is a function of i, from a repeated 1 MiB block
// rotated by the block number so no two consecutive blocks are equal.
const base = Uint8Array.from({ length: BLOCK }, (_, i) => (i * 2654435761 >>> 13) & 255);
const blockAt = n => { const b = new Uint8Array(BLOCK), r = (n * 7919) % BLOCK; b.set(base.subarray(r), 0); b.set(base.subarray(0, r), BLOCK - r); return b; };
const bytesAt = (from, length) => { const out = new Uint8Array(length); for (let k = 0; k < length;) { const pos = from + k, b = blockAt(Math.floor(pos / BLOCK)), o = pos % BLOCK, n = Math.min(length - k, BLOCK - o); out.set(b.subarray(o, o + n), k); k += n; } return out; };

const t0 = Date.now(), results = [];
const mine = { md5: Hs.md5(), sha1: Hs.sha1() }, theirs = { md5: createHash('md5'), sha1: createHash('sha1') };
let sent = 0;
for (const boundary of BOUNDARIES) {
  const copyAt = boundary - 64;
  // Stream whole blocks up to the copy point.
  while (sent < copyAt) {
    const n = Math.min(BLOCK - sent % BLOCK, copyAt - sent), part = n === BLOCK ? blockAt(sent / BLOCK) : bytesAt(sent, n);
    for (const a of ['md5', 'sha1']) { mine[a].update(part); theirs[a].update(part); }
    sent += n;
  }
  for (const offset of OFFSETS) {
    const length = boundary + offset, tail = bytesAt(copyAt, length - copyAt);
    for (const a of ['md5', 'sha1']) {
      const got = mine[a].copy().update(tail).digest(), want = theirs[a].copy().update(tail).digest('hex');
      results.push({ algorithm: a, length, boundary, offset, digest: got, reference: want, equal: got === want });
      assert.equal(got, want, `${a} at ${length} bytes`);
    }
    console.log(`PASS ${(length / MiB).toFixed(6)} MiB (${length} bytes): MD5 and SHA-1 agree with Node crypto`);
  }
}
const seconds = (Date.now() - t0) / 1000;
console.log(`Large-length checks passed: ${results.length} digests, ${(sent / GiB).toFixed(2)} GiB streamed in ${seconds.toFixed(1)} s`);
if (OUT) await writeFile(OUT, JSON.stringify({ streamedBytes: sent, seconds, results }, null, 2));
