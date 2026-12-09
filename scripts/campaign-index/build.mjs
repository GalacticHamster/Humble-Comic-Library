#!/usr/bin/env node
// Builds or updates campaign-index.js from archived captures of Humble Bundle's public pages:
// Common Crawl's crawl archives first, then Internet Archive (Wayback Machine) captures for weeks
// Common Crawl does not cover. See docs/campaign-index.md.
//
//   node scripts/campaign-index/build.mjs [options]
//     --source <all|cc|ia>  sources to request (default all)
//     --cache <dir>       cache directory (default .cache/campaign-index, ignored by Git)
//     --out <file>        output (default campaign-index.js)
//     --since <date>      first date to cover (default 2012-09-01)
//     --step <days>       Wayback Machine slot length (default 7)
//     --pace <seconds>    pause between Wayback Machine requests (default 8)
//     --cc-pace <seconds> pause between Common Crawl requests (default 1.5)
//     --max <n>           stop after n Wayback Machine capture requests (default unlimited)
//     --refresh-lists     fetch new Wayback Machine capture lists even if the cached ones are recent
//     --emit-only         rebuild the output from the cache without any request
//     --reextract         re-read kept unrecognized pages with the current extractor (no request)
//
// Resumable and incremental: capture lists and every capture's extracted facts are cached; a
// later run requests only captures it has not processed (new crawls, new slots and earlier
// failures). Pages the extractor does not recognize are kept gzip-compressed in the cache (raw/),
// so an extractor update can re-read them (--reextract) without new requests; they are never
// packaged. Requests go to index.commoncrawl.org, data.commoncrawl.org and web.archive.org only,
// one at a time, paced, with long pauses when a service throttles.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import zlib from 'node:zlib';
import https from 'node:https';
import { extract, captureTime } from './extract.mjs';
import { merge, render } from './merge.mjs';
import { createCommonCrawl } from './commoncrawl.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2), opt = (k, d) => { const i = args.indexOf('--' + k); return i < 0 ? d : args[i + 1]; }, flag = k => args.includes('--' + k);
const CACHE = path.resolve(root, opt('cache', '.cache/campaign-index')), OUT = path.resolve(root, opt('out', 'campaign-index.js'));
const SINCE = Date.parse(opt('since', '2012-09-01')), STEP = Number(opt('step', 7)), PACE = Number(opt('pace', 8)) * 1000, MAX = Number(opt('max', Infinity));
const SOURCE = opt('source', 'all'), OFFLINE = flag('emit-only') || flag('reextract');
const DAY = 86400000, AGENT = 'HumbleLibrary-campaign-index/1 (offline index build; paced)';

// Wayback Machine landing pages, in order of preference within a slot. Since 2019 each lists every
// live bundle (books, games, software); before that a page shows the live bundle of its category.
const PAGES = [
  { id: 'books', url: 'www.humblebundle.com/books' },
  { id: 'home', url: 'www.humblebundle.com/' },
  { id: 'games', url: 'www.humblebundle.com/games' },
  { id: 'software', url: 'www.humblebundle.com/software' },
  { id: 'bundles', url: 'www.humblebundle.com/bundles' }
];
// Book and comic campaigns use every slot; single-category game and software pages (before the
// all-bundle pages) use every second slot. page: the landing page kind ('books-bundle' counts as books).
const BOOKISH = /(?:e?books?|comics?)/iu;
const TRACKS = [
  { id: 'books', pages: ['books', 'home', 'games', 'software', 'bundles'], every: 1, wants: c => c.mode === 'json' || (c.mode === 'title' && (kind(c) === 'books' || c.campaigns.some(x => BOOKISH.test(x.name)))) },
  { id: 'games', pages: ['home', 'games'], every: 2, wants: c => c.mode === 'json' || (c.mode === 'title' && ['home', 'games'].includes(kind(c))) },
  { id: 'software', pages: ['software'], every: 2, wants: c => c.mode === 'json' || (c.mode === 'title' && kind(c) === 'software') }
];
const kind = c => String(c.page).replace(/-bundle$/u, '');

// ------------------------------------------------------------------ cache
fs.mkdirSync(path.join(CACHE, 'lists'), { recursive: true });
const LOG = path.join(CACHE, 'captures.jsonl');
const keyOf = r => r.source === 'cc' ? 'cc:' + r.url + '@' + r.ts : r.page + '@' + r.ts;
const results = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const latest = new Map(), attempts = new Map();
const note = r => { latest.set(keyOf(r), r); if (r.status !== 'ok') attempts.set(keyOf(r), (attempts.get(keyOf(r)) ?? 0) + 1); };
for (const r of results) note(r);
const record = r => { fs.appendFileSync(LOG, JSON.stringify(r) + '\n'); note(r); };
const rawFile = r => path.join(CACHE, 'raw', r.source === 'cc'
  ? `cc-${r.page}-${r.ts}-${crypto.createHash('sha1').update(r.url).digest('hex').slice(0, 8)}.html.gz`
  : `${r.page}-${r.ts}.html.gz`);
function keepRaw(r, body) { fs.mkdirSync(path.join(CACHE, 'raw'), { recursive: true }); fs.writeFileSync(rawFile(r), zlib.gzipSync(body)); }
function result(base, body) {
  if (!body) return { ...base, status: 'failed', mode: 'none', campaigns: [] };
  const x = extract(body, base.ts), r = { ...base, bytes: body.length, status: 'ok', mode: x.mode, campaigns: x.campaigns };
  if (x.mode === 'none') keepRaw(r, body);
  return r;
}
// Re-reads kept pages with the current extractor; a page now recognized gets a new result line.
function reextract() {
  let n = 0;
  for (const r of [...latest.values()]) {
    if (r.status !== 'ok' || r.mode !== 'none' || !fs.existsSync(rawFile(r))) continue;
    const x = extract(zlib.gunzipSync(fs.readFileSync(rawFile(r))).toString('utf8'), r.ts);
    if (x.mode === 'none') continue;
    record({ ...r, at: new Date().toISOString(), mode: x.mode, campaigns: x.campaigns, reextracted: true }); n++;
  }
  console.log(`re-extracted ${n} kept pages`);
}

// ------------------------------------------------------------------ Common Crawl
async function commonCrawl() {
  const cc = createCommonCrawl({ cache: CACHE, pace: Number(opt('cc-pace', 1.5)) * 1000 });
  const crawls = await cc.crawls();
  let read = 0, incomplete = 0;
  for (const crawl of crawls) {
    const rows = await cc.captures(crawl);
    if (rows === null) { incomplete++; console.log(`  ${crawl}: capture list unavailable; retried on a later run`); continue; }
    const todo = cc.choose(rows).filter(r => { const k = 'cc:' + r[1] + '@' + r[0], c = latest.get(k); return c?.status !== 'ok' && (attempts.get(k) ?? 0) < 3; });
    if (!todo.length) continue;
    console.log(`  ${crawl}: ${rows.length} Humble captures, reading ${todo.length}`);
    for (const r of todo) {
      const got = await cc.record(r);
      const x = result({ source: 'cc', crawl, page: r[2], url: r[1], ts: r[0], at: new Date().toISOString(), http: got.http }, got.html);
      record(x); read++;
    }
    const ok = [...latest.values()].filter(x => x.source === 'cc' && x.crawl === crawl && x.status === 'ok');
    console.log(`  ${crawl}: ${ok.filter(x => x.mode === 'json').length} all-bundle pages, ${ok.filter(x => x.mode === 'title').length} single-bundle pages`);
  }
  console.log(`Common Crawl: read ${read} records (${cc.requests()} requests)${incomplete ? `, ${incomplete} crawls incomplete` : ''}`);
}

// ------------------------------------------------------------------ Wayback Machine
// A plain HTTPS GET with minimal headers, following redirects. The Wayback Machine answered Node's
// fetch() (browser-style headers such as sec-fetch-mode) with HTTP 429 while serving the same
// request from a plain client.
function plainGet(url, hops = 0) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'user-agent': AGENT, accept: '*/*' }, timeout: 120000 }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops < 5) {
        res.resume(); resolve(plainGet(new URL(res.headers.location, url).href, hops + 1)); return;
      }
      const chunks = []; res.on('data', c => chunks.push(c));
      // Raw captures (id_) keep the original response's content encoding.
      res.on('end', () => {
        let body = Buffer.concat(chunks);
        const enc = String(res.headers['content-encoding'] ?? '').toLowerCase();
        try { if (enc === 'gzip' || enc === 'x-gzip') body = zlib.gunzipSync(body); else if (enc === 'deflate') body = zlib.inflateSync(body); else if (enc === 'br') body = zlib.brotliDecompressSync(body); } catch { /* not actually encoded */ }
        resolve({ status: res.statusCode, body: body.toString('utf8'), retryAfter: Number(res.headers['retry-after']) || 0 });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(Object.assign(Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
  });
}
let requests = 0, blocks = 0, lastRequest = 0, okRun = 0;
const BACKOFF = [60, 300, 900, 1800, 3600, 3600];
// One paced request. A network error is retried once at once (a kept-alive connection the archive
// closed between requests fails on reuse; the retry opens a new one). Throttling (429/503, or a
// network error again) pauses for increasing periods (reset after 10 answered requests in a row)
// and retries; after six such pauses the run stops (the cache keeps the progress).
async function get(url) {
  let retried = false;
  for (;;) {
    const wait = lastRequest + PACE - Date.now(); if (wait > 0 && !retried) await sleep(wait);
    lastRequest = Date.now(); requests++;
    let status = 0, body = '', retryAfter = 0, cause = '';
    try { ({ status, body, retryAfter } = await plainGet(url)); } catch (e) { status = 0; cause = e.code ?? e.message; }
    if (status === 0 && !retried) { retried = true; console.log(`  network error (${cause}); retrying on a new connection`); await sleep(2000); continue; }
    retried = false;
    if (status === 429 || status === 0 || status === 503) {
      if (blocks >= BACKOFF.length) throw Error('The archive keeps refusing requests; stopping. Run again later to resume.');
      okRun = 0;
      const pause = Math.max(BACKOFF[blocks++], retryAfter); console.log(`  archive throttling (${status || cause || 'network error'}); pausing ${pause / 60} min`);
      await sleep(pause * 1000); continue;
    }
    if (++okRun >= 10) blocks = 0;
    return { status, body };
  }
}
async function captureList(page) {
  const file = path.join(CACHE, 'lists', page.id + '.json');
  const cached = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  if (OFFLINE) return cached?.rows ?? [];
  if (cached && !flag('refresh-lists') && Date.now() - Date.parse(cached.fetchedAt) < 7 * DAY) return cached.rows;
  const from = cached?.rows.at(-1)?.[0] ?? null;
  // One capture per day, successful HTML responses only.
  const url = `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(page.url)}&output=json&fl=timestamp,length&filter=statuscode:200&filter=mimetype:text/html&collapse=timestamp:8${from ? '&from=' + from : ''}`;
  const { status, body } = await get(url);
  if (status !== 200) { console.log(`  capture list for ${page.id}: HTTP ${status}; using the cached list`); return cached?.rows ?? []; }
  const fresh = JSON.parse(body || '[]').slice(1).map(r => [r[0], Number(r[1]) || 0]);
  const rows = [...new Map([...(cached?.rows ?? []), ...fresh].map(r => [r[0], r])).values()].sort((a, b) => a[0] < b[0] ? -1 : 1);
  fs.writeFileSync(file, JSON.stringify({ page: page.url, fetchedAt: new Date().toISOString(), rows }));
  console.log(`  capture list for ${page.id}: ${rows.length} days (${fresh.length} new)`);
  return rows;
}
async function wayback() {
  const lists = new Map();
  for (const p of PAGES) lists.set(p.id, await captureList(p));
  const slots = Math.ceil((Date.now() - SINCE) / (STEP * DAY)), byPage = new Map(PAGES.map(p => [p.id, p]));
  // Usable results of both sources by time, for slot completion. A bundle's own page naming only
  // that bundle says nothing about what was on sale when it was captured.
  const usable = () => [...latest.values()].filter(r => r.status === 'ok' && (r.mode === 'json' || (r.mode === 'title' && !String(r.page).endsWith('-bundle')))).map(r => ({ r, t: captureTime(r.ts) }));
  let pool = usable(), fetched = 0;
  for (let s = 0; s < slots && requests < MAX; s++) {
    const from = SINCE + s * STEP * DAY, to = from + STEP * DAY;
    for (const track of TRACKS) {
      if (s % track.every) continue;
      // A page listing every live bundle serves every track; a single-bundle page serves its own.
      if (pool.some(({ r, t }) => t >= from && t < to && (r.mode === 'json' || (track.pages.includes(kind(r)) && track.wants(r))))) continue;
      const inSlot = id => (lists.get(id) ?? []).filter(r => { const t = captureTime(r[0]); return t >= from && t < to; });
      // At most three captures per slot and track, counting those processed in earlier runs.
      let spent = track.pages.reduce((n, id) => n + inSlot(id).filter(r => latest.get(id + '@' + r[0])?.status === 'ok').length, 0);
      for (const id of track.pages) {
        // Larger captures first (small ones are often script-only shells); at most two per page.
        const candidates = inSlot(id).sort((a, b) => b[1] - a[1]).filter(r => { const c = latest.get(id + '@' + r[0]); return c?.status !== 'ok' && (attempts.get(id + '@' + r[0]) ?? 0) < 3; }).slice(0, 2);
        let served = false;
        for (const [ts] of candidates) {
          if (requests >= MAX || spent >= 3) break;
          spent++;
          const { status, body } = await get(`https://web.archive.org/web/${ts}id_/https://${byPage.get(id).url}`);
          const r = result({ page: id, ts, at: new Date().toISOString(), http: status }, status === 200 ? body : null);
          record(r); fetched++; if (r.status === 'ok' && r.mode !== 'none') pool.push({ r, t: captureTime(ts) });
          console.log(`${new Date(from).toISOString().slice(0, 10)} ${track.id.padEnd(8)} ${id.padEnd(8)} ${ts} ${r.status} ${r.mode} ${r.campaigns.length}`);
          if (r.status === 'ok' && track.wants(r)) { served = true; break; }
          if (r.status === 'ok') break;   // usable for another track; try the next page
        }
        if (served || requests >= MAX || spent >= 3) break;
      }
    }
  }
  console.log(`Wayback Machine: fetched ${fetched} captures (${requests} requests)`);
}

function emit() {
  const index = merge([...latest.values()]);
  fs.writeFileSync(OUT, render(index, { builtAt: new Date().toISOString().slice(0, 10) }));
  const precision = index.campaigns.reduce((m, c) => (m[c[6]] = (m[c[6]] ?? 0) + 1, m), {});
  console.log(`wrote ${path.relative(root, OUT)}: ${index.campaigns.length} campaigns`, precision, `${fs.statSync(OUT).size} bytes`);
}

async function main() {
  if (flag('reextract')) reextract();
  let stopped = null;
  if (!OFFLINE) {
    if (SOURCE === 'all' || SOURCE === 'cc') await commonCrawl();
    emit();   // keep what Common Crawl gave even if the Wayback Machine stops the run
    if (SOURCE === 'all' || SOURCE === 'ia') { try { await wayback(); } catch (e) { stopped = e; } }
  }
  emit();
  if (stopped) { console.error(stopped.message); process.exitCode = 1; }
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
