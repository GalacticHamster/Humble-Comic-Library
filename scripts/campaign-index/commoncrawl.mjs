// Common Crawl source for the campaign index: captures of Humble Bundle pages in Common Crawl's
// public crawl archives (index.commoncrawl.org for the capture lists, data.commoncrawl.org for the
// records). Each crawl captures Humble's pages on many days of its two to three weeks; since 2019
// every Humble page lists all live bundles with their windows, so one page per day is enough.
// Before 2019 a page names the live bundle of its own category, and a bundle's own page
// (/books/<name>) carries that bundle's window.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { setTimeout as sleep } from 'node:timers/promises';

const AGENT = 'HumbleLibrary-campaign-index/1 (offline index build; paced)';
const FIRST_CRAWL = 'CC-MAIN-2013-20';   // the first crawl with a capture index
const LANDING = ['', 'books', 'games', 'software', 'bundles'];

// The page kind of a Humble URL: a landing page ('home', 'books', ...), a bundle page
// ('books-bundle', ...) or null (store, account and other pages).
export function pageKind(url) {
  let p; try { p = new URL(url).pathname.split('/').filter(Boolean); } catch { return null; }
  if (p.length === 0) return 'home';
  if (p.length === 1 && LANDING.includes(p[0])) return p[0];
  if (p.length === 2 && ['books', 'games', 'software'].includes(p[0]) && /^[a-z0-9-]+$/u.test(p[1])) return p[0] + '-bundle';
  return null;
}

// Splits a WARC response record into its HTTP body (decoded), or null.
export function warcBody(gz) {
  const buf = zlib.gunzipSync(gz);
  const a = buf.indexOf('\r\n\r\n'); if (a < 0) return null;
  const b = buf.indexOf('\r\n\r\n', a + 4); if (b < 0) return null;
  const headers = buf.subarray(a + 4, b).toString('latin1');
  if (!/^HTTP\/\S+ 200\b/u.test(headers)) return null;
  let body = buf.subarray(b + 4);
  const enc = (/^content-encoding:\s*(\S+)/imu.exec(headers) ?? [])[1]?.toLowerCase();
  try { if (enc === 'gzip') body = zlib.gunzipSync(body); else if (enc === 'br') body = zlib.brotliDecompressSync(body); else if (enc === 'deflate') body = zlib.inflateSync(body); } catch { /* stored decoded */ }
  return body.toString('utf8');
}

export function createCommonCrawl({ cache, pace = 1500 }) {
  let last = 0, requests = 0;
  async function get(url, headers = {}) {
    for (let n = 0; ; n++) {
      const wait = last + pace - Date.now(); if (wait > 0) await sleep(wait);
      last = Date.now(); requests++;
      let status = 0, body = null, range = null;
      try { const r = await fetch(url, { headers: { 'user-agent': AGENT, ...headers }, signal: AbortSignal.timeout(180000) }); status = r.status; range = r.headers.get("content-range"); body = Buffer.from(await r.arrayBuffer()); } catch { status = 0; }
      if (status === 200 || status === 206 || status === 404) return { status, body, range };
      if (n >= 4) return { status, body: null };
      const pause = [30, 60, 120, 300][n]; console.log(`  Common Crawl ${status || 'network error'}; retrying in ${pause} s`); await sleep(pause * 1000);
    }
  }
  const dir = path.join(cache, 'cc'); fs.mkdirSync(dir, { recursive: true });
  // All crawls with an index, oldest first (cached for 7 days).
  async function crawls() {
    const file = path.join(dir, 'collinfo.json');
    if (!fs.existsSync(file) || Date.now() - fs.statSync(file).mtimeMs > 7 * 86400000) {
      const { status, body } = await get('https://index.commoncrawl.org/collinfo.json');
      if (status === 200) fs.writeFileSync(file, body);
    }
    if (!fs.existsSync(file)) return [];
    return JSON.parse(fs.readFileSync(file, 'utf8')).map(c => c.id).filter(id => id >= FIRST_CRAWL).sort();
  }
  // Humble landing and bundle page captures of one crawl (cached; a crawl never changes once
  // published, so a complete list is fetched once).
  //
  // The list comes from the crawl's static capture index on data.commoncrawl.org (the query server
  // index.commoncrawl.org is frequently overloaded): cluster.idx, sorted by SURT key, names the
  // compressed index block holding each run of about 3,000 captures. A binary search over
  // cluster.idx with small range reads finds the blocks for "com,humblebundle)/"; only those blocks
  // are read.
  const PREFIX = 'com,humblebundle)/', UPPER = 'com,humblebundle)0';   // '0' follows '/'
  async function captures(crawl) {
    const file = path.join(dir, crawl + '.json');
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
    const base = `https://data.commoncrawl.org/cc-index/collections/${crawl}/indexes/`;
    const head = await get(base + 'cluster.idx', { range: 'bytes=0-0' });
    if (head.status === 404) { fs.writeFileSync(file, '[]'); return []; }
    const size = Number((/\/(\d+)$/u.exec(head.range ?? '') ?? [])[1]);
    if (head.status !== 206 || !size) return null;
    // The first complete line at or after pos: [line, start, end] (null at the end of the file).
    const CHUNK = 8192;
    async function lineAt(pos) {
      const { status, body } = await get(base + 'cluster.idx', { range: `bytes=${pos}-${Math.min(size, pos + CHUNK) - 1}` });
      if (status !== 206 || !body) throw Error('read');
      const text = body.toString('latin1'), a = pos === 0 ? 0 : text.indexOf('\n') + 1, b = text.indexOf('\n', a);
      if (a <= 0 && pos !== 0 || b < 0) return null;
      return [text.slice(a, b), pos + a, pos + b + 1];
    }
    const keyOf = line => line.split('\t')[0];
    let blocks;
    try {
      // Largest line start whose key sorts before the prefix: the block that may hold its first captures.
      let lo = 0, hi = size, start = 0;
      while (hi - lo > CHUNK) {
        const mid = Math.floor((lo + hi) / 2), l = await lineAt(mid);
        if (!l || keyOf(l[0]) >= PREFIX) hi = mid; else { lo = mid; start = l[1]; }
      }
      // Read forward from there until a block starts at or after the end of the prefix.
      blocks = [];
      let pos = start, done = false;
      while (!done && pos < size) {
        const { status, body } = await get(base + 'cluster.idx', { range: `bytes=${pos}-${Math.min(size, pos + 65536) - 1}` });
        if (status !== 206 || !body) throw Error('read');
        const text = body.toString('latin1'), lines = text.split('\n'), complete = pos + 65536 >= size ? lines : lines.slice(0, -1);
        for (const line of complete) {
          if (!line) continue;
          const [key, cdx, offset, length] = line.split('\t');
          if (key >= UPPER) { done = true; break; }
          blocks.push({ key, cdx, offset: +offset, length: +length });
        }
        pos += complete.reduce((n, l) => n + Buffer.byteLength(l, 'latin1') + 1, 0);
        if (complete.length === 0) break;
      }
    } catch { return null; }
    // The last block before the prefix may hold Humble captures only at its end; read it too.
    const rows = [];
    for (const b of blocks) {
      const { status, body } = await get(base + b.cdx, { range: `bytes=${b.offset}-${b.offset + b.length - 1}` });
      if (status !== 206 || !body) return null;   // incomplete: retried on a later run
      for (const line of zlib.gunzipSync(body).toString('utf8').split('\n')) {
        if (!line.startsWith(PREFIX)) continue;
        let r; try { r = JSON.parse(line.slice(line.indexOf('{'))); } catch { continue; }
        const kind = pageKind(r.url);
        if (r.status === '200' && kind && (!r.mime || /html/u.test(r.mime))) rows.push([line.split(' ')[1], r.url, kind, r.filename, +r.offset, +r.length]);
      }
    }
    rows.sort((a, b) => a[0] < b[0] ? -1 : 1);
    fs.writeFileSync(file, JSON.stringify(rows));
    return rows;
  }
  // Captures to read from one crawl: per day the largest landing page (home first, then books,
  // games, software, bundles; any bundle page if no landing page), and before 2019 also the books
  // landing page and every distinct book bundle page.
  function choose(rows) {
    const out = new Map(), pref = ['home', 'books', 'games', 'software', 'bundles', 'books-bundle', 'games-bundle', 'software-bundle'];
    const byDay = new Map(); for (const r of rows) { const d = r[0].slice(0, 8); if (!byDay.has(d)) byDay.set(d, []); byDay.get(d).push(r); }
    for (const list of byDay.values()) {
      const best = [...list].sort((a, b) => pref.indexOf(a[2]) - pref.indexOf(b[2]) || b[5] - a[5])[0];
      out.set(best[1] + '@' + best[0], best);
      if (best[0] < '2019') { const books = list.filter(r => r[2] === 'books').sort((a, b) => b[5] - a[5])[0]; if (books) out.set(books[1] + '@' + books[0], books); }
    }
    const slugs = new Map();
    for (const r of rows) if (r[0] < '2019' && r[2] === 'books-bundle') { const k = new URL(r[1]).pathname; if (!slugs.has(k) || slugs.get(k)[5] < r[5]) slugs.set(k, r); }
    for (const r of slugs.values()) out.set(r[1] + '@' + r[0], r);
    return [...out.values()];
  }
  async function record(r) {
    const { status, body } = await get('https://data.commoncrawl.org/' + r[3], { range: `bytes=${r[4]}-${r[4] + r[5] - 1}` });
    if ((status !== 206 && status !== 200) || !body) return { status: 'failed', http: status, html: null };
    let html = null; try { html = warcBody(body); } catch { html = null; }
    return { status: html ? 'ok' : 'failed', http: status, html };
  }
  return { crawls, captures, choose, record, requests: () => requests };
}
