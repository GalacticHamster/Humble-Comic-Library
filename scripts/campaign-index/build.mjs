#!/usr/bin/env node
// Builds or updates campaign-index.js from Internet Archive captures of Humble Bundle landing pages.
// See docs/campaign-index.md.
//
//   node scripts/campaign-index/build.mjs [options]
//     --cache <dir>       cache directory (default .cache/campaign-index, ignored by Git)
//     --out <file>        output (default campaign-index.js)
//     --since <date>      first date to cover (default 2012-09-01)
//     --step <days>       slot length for all-bundle pages (default 7)
//     --pace <seconds>    pause between archive requests (default 8)
//     --max <n>           stop after n capture requests (default unlimited)
//     --refresh-lists     fetch new capture lists even if the cached ones are recent
//     --emit-only         rebuild the output from the cache without any request
//     --reextract         re-read kept unrecognized pages with the current extractor (no request)
//
// Resumable and incremental: capture lists and every capture's extracted facts are cached; a
// later run requests only captures it has not processed (new slots and earlier failures). Pages
// the extractor does not recognize are kept gzip-compressed in the cache (raw/), so an extractor
// update can re-read them (--reextract) without new requests; they are never packaged. Requests go
// to web.archive.org only, one at a time, paced, with long pauses when the archive throttles.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import zlib from 'node:zlib';
import { extract, captureTime } from './extract.mjs';
import { merge, render } from './merge.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2), opt = (k, d) => { const i = args.indexOf('--' + k); return i < 0 ? d : args[i + 1]; }, flag = k => args.includes('--' + k);
const CACHE = path.resolve(root, opt('cache', '.cache/campaign-index')), OUT = path.resolve(root, opt('out', 'campaign-index.js'));
const SINCE = Date.parse(opt('since', '2012-09-01')), STEP = Number(opt('step', 7)), PACE = Number(opt('pace', 8)) * 1000, MAX = Number(opt('max', Infinity));
const DAY = 86400000, AGENT = 'HumbleLibrary-campaign-index/1 (offline index build; paced)';

// Landing pages, in order of preference within a slot. Since 2019 each lists every live bundle
// (books, games, software); before that a page shows the live bundle of its own category.
const PAGES = [
  { id: 'books', url: 'www.humblebundle.com/books', category: 'books' },
  { id: 'home', url: 'www.humblebundle.com/', category: 'games' },
  { id: 'games', url: 'www.humblebundle.com/games', category: 'games' },
  { id: 'software', url: 'www.humblebundle.com/software', category: 'software' },
  { id: 'bundles', url: 'www.humblebundle.com/bundles', category: null }
];
// Book and comic campaigns use every slot; single-category game and software pages (before the
// all-bundle pages) use every second slot.
const TRACKS = [
  { id: 'books', pages: ['books', 'home', 'games', 'software', 'bundles'], every: 1, wants: c => c.mode === 'json' || (c.mode === 'title' && (c.page === 'books' || c.campaigns.some(x => /(?:e?books?|comics?)/iu.test(x.name)))) },
  { id: 'games', pages: ['home', 'games'], every: 2, wants: c => c.mode === 'json' || (c.mode === 'title' && (c.page === 'home' || c.page === 'games')) },
  { id: 'software', pages: ['software'], every: 2, wants: c => c.mode === 'json' || (c.mode === 'title' && c.page === 'software') }
];

fs.mkdirSync(path.join(CACHE, 'lists'), { recursive: true });
const LOG = path.join(CACHE, 'captures.jsonl');
const results = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const latest = new Map(); for (const r of results) latest.set(r.page + '@' + r.ts, r);
const attempts = new Map(); for (const r of results) if (r.status !== 'ok') attempts.set(r.page + '@' + r.ts, (attempts.get(r.page + '@' + r.ts) ?? 0) + 1);
const record = r => { fs.appendFileSync(LOG, JSON.stringify(r) + '\n'); latest.set(r.page + '@' + r.ts, r); if (r.status !== 'ok') attempts.set(r.page + '@' + r.ts, (attempts.get(r.page + '@' + r.ts) ?? 0) + 1); };

let requests = 0, blocks = 0, lastRequest = 0, okRun = 0;
const pace = PACE;
const BACKOFF = [60, 300, 900, 1800, 3600, 3600];
// One paced request. A network error is retried once at once (a kept-alive connection the archive
// closed between requests fails on reuse; the retry opens a new one). Throttling (429/503, or a
// network error again) pauses for increasing periods (reset after 10 answered requests in a row)
// and retries; after six such pauses the
// run stops (the cache keeps the progress).
async function get(url) {
  let retried = false;
  for (;;) {
    const wait = lastRequest + pace - Date.now(); if (wait > 0 && !retried) await sleep(wait);
    lastRequest = Date.now(); requests++;
    let status = 0, body = '', retryAfter = 0, cause = '';
    try {
      const r = await fetch(url, { headers: { 'user-agent': AGENT }, signal: AbortSignal.timeout(120000), redirect: 'follow' });
      status = r.status; retryAfter = Number(r.headers.get('retry-after')) || 0; body = await r.text();
    } catch (e) { status = 0; cause = e.cause?.code ?? e.cause?.message ?? e.message; }
    if (status === 0 && !retried) { retried = true; console.log(`  network error (${cause}); retrying on a new connection`); await sleep(2000); continue; }
    retried = false;
    if (status === 429 || status === 0 || status === 503) {
      if (blocks >= BACKOFF.length) throw Error('The archive keeps refusing requests; stopping. Run again later to resume.');
      okRun = 0;
      const pause = Math.max(BACKOFF[blocks++], retryAfter); console.log(`  archive throttling (${status || cause || 'network error'}); pausing ${pause / 60} min`);
      await sleep(pause * 1000); continue;
    }
    // The escalation resets only after 10 consecutive answered requests.
    if (++okRun >= 10) blocks = 0;
    return { status, body };
  }
}

async function captureList(page) {
  const file = path.join(CACHE, 'lists', page.id + '.json');
  const cached = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  if (flag('emit-only') || flag('reextract')) return cached?.rows ?? [];
  if (cached && ((!flag('refresh-lists') && Date.now() - Date.parse(cached.fetchedAt) < 7 * DAY))) return cached.rows;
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

async function fetchCapture(page, ts) {
  const { status, body } = await get(`https://web.archive.org/web/${ts}id_/https://${page.url}`);
  const base = { page: page.id, ts, at: new Date().toISOString(), http: status, bytes: body.length };
  if (status !== 200 || !body) return { ...base, status: 'failed', mode: 'none', campaigns: [] };
  const r = extract(body, ts);
  if (r.mode === 'none') keepRaw(page.id, ts, body);
  return { ...base, status: 'ok', mode: r.mode, campaigns: r.campaigns };
}
const rawFile = (id, ts) => path.join(CACHE, 'raw', `${id}-${ts}.html.gz`);
function keepRaw(id, ts, body) { fs.mkdirSync(path.join(CACHE, 'raw'), { recursive: true }); fs.writeFileSync(rawFile(id, ts), zlib.gzipSync(body)); }
// Re-reads kept pages with the current extractor; a page now recognized gets a new result line.
function reextract() {
  let n = 0;
  for (const r of [...latest.values()]) {
    if (r.status !== 'ok' || r.mode !== 'none' || !fs.existsSync(rawFile(r.page, r.ts))) continue;
    const x = extract(zlib.gunzipSync(fs.readFileSync(rawFile(r.page, r.ts))).toString('utf8'), r.ts);
    if (x.mode === 'none') continue;
    record({ ...r, at: new Date().toISOString(), mode: x.mode, campaigns: x.campaigns, reextracted: true }); n++;
  }
  console.log(`re-extracted ${n} kept pages`);
}

async function main() {
  const lists = new Map();
  for (const p of PAGES) lists.set(p.id, await captureList(p));
  if (flag('reextract')) reextract();
  if (!flag('emit-only') && !flag('reextract')) {
    const now = Date.now(), slots = Math.ceil((now - SINCE) / (STEP * DAY));
    const byPage = new Map(PAGES.map(p => [p.id, p]));
    let fetched = 0;
    for (let s = 0; s < slots && requests < MAX; s++) {
      const from = SINCE + s * STEP * DAY, to = from + STEP * DAY;
      for (const track of TRACKS) {
        if (s % track.every) continue;
        // Captures in this slot already processed with usable data for this track.
        const inSlot = id => (lists.get(id) ?? []).filter(r => { const t = captureTime(r[0]); return t >= from && t < to; });
        // A page listing every live bundle serves every track.
        const done = () => PAGES.some(p => inSlot(p.id).some(r => { const c = latest.get(p.id + '@' + r[0]); return c?.status === 'ok' && (c.mode === 'json' || (track.pages.includes(p.id) && track.wants(c))); }));
        if (done()) continue;
        // At most three captures per slot and track, counting those processed in earlier runs (a
        // slot whose pages show no bundle of this category is not tried again on every run).
        let spent = track.pages.reduce((n, id) => n + inSlot(id).filter(r => latest.get(id + '@' + r[0])?.status === 'ok').length, 0);
        for (const id of track.pages) {
          // Larger captures first (small ones are often script-only shells); at most two per page.
          const candidates = inSlot(id).sort((a, b) => b[1] - a[1]).filter(r => { const c = latest.get(id + '@' + r[0]); return !(c?.status === 'ok') && (attempts.get(id + '@' + r[0]) ?? 0) < 3; }).slice(0, 2);
          let served = false;
          for (const [ts] of candidates) {
            if (requests >= MAX || spent >= 3) break;
            spent++;
            const r = await fetchCapture(byPage.get(id), ts); record(r); fetched++;
            console.log(`${new Date(from).toISOString().slice(0, 10)} ${track.id.padEnd(8)} ${id.padEnd(8)} ${ts} ${r.status} ${r.mode} ${r.campaigns.length}`);
            if (r.status === 'ok' && track.wants({ ...r, page: id })) { served = true; break; }
            // A usable page that does not serve this track (e.g. a single-bundle page of another
            // category) is kept; try the next page.
            if (r.status === 'ok') break;
          }
          if (served || requests >= MAX || spent >= 3) break;
        }
      }
    }
    console.log(`fetched ${fetched} captures (${requests} requests)`);
  }
  const index = merge([...latest.values()]);
  fs.writeFileSync(OUT, render(index, { builtAt: new Date().toISOString().slice(0, 10) }));
  const precision = index.campaigns.reduce((m, c) => (m[c[6]] = (m[c[6]] ?? 0) + 1, m), {});
  console.log(`wrote ${path.relative(root, OUT)}: ${index.campaigns.length} campaigns`, precision, `${fs.statSync(OUT).size} bytes`);
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
