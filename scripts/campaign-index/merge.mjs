// Turns cached capture results into the packaged campaign index (campaign-index.js).
import { captureTime } from './extract.mjs';

const DAY = 86400000;
export const day = t => new Date(t).toISOString().slice(0, 10);
const nameKey = s => String(s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();

// captures: [{ page, ts, status, mode, campaigns }] (only status 'ok' lines are used).
// Returns { campaigns: [[name, aliases, machine, start, end, category, precision]], observed }.
// The store's own page title, read as a bundle name by earlier extractor versions.
const STORE_TITLE = /^humble bundles*(?:$|[|–:-])/iu;
export function merge(captures) {
  const ok = captures.filter(c => c.status === 'ok').map(c => ({ ...c, campaigns: (c.campaigns ?? []).filter(x => !STORE_TITLE.test(x.name)) }));
  // 1. Campaigns with a stated window, grouped by identifier (or name) and start within 10 days.
  const windows = new Map();
  for (const cap of ok) for (const c of cap.campaigns ?? []) {
    if (c.precision !== 'window') continue;
    const id = c.machine ? 'm:' + c.machine : 'n:' + nameKey(c.name);
    const list = windows.get(id) ?? []; windows.set(id, list);
    let w = list.find(x => Math.abs(x.start - c.start) <= 10 * DAY);
    if (!w) list.push(w = { names: new Map(), machine: c.machine ?? null, start: c.start, end: c.end, category: c.category ?? null, seen: [] });
    for (const n of [c.name, ...(c.aliases ?? [])]) w.names.set(n, (w.names.get(n) ?? 0) + 1);
    w.start = Math.min(w.start, c.start); w.end = Math.max(w.end, c.end); w.category ??= c.category ?? null;
    w.seen.push(captureTime(cap.ts));
  }
  const out = [];
  for (const list of windows.values()) for (const w of list) {
    const names = [...w.names].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(x => x[0]);
    out.push({ name: names[0], aliases: names.slice(1), machine: w.machine, start: w.start, end: w.end, category: w.category, precision: 'window' });
  }
  // 2. Title sightings without a window: runs of captures (a gap over 45 days starts a new run),
  //    unless a windowed campaign of the same name covers them. Only landing pages count: they show
  //    what is on sale at capture time, while a bundle's own page (page kind '*-bundle') stays
  //    online after its campaign ended and would report it as live again.
  const sightings = new Map();
  for (const cap of ok) for (const c of cap.campaigns ?? []) if (c.precision === 'sighting' && !String(cap.page).endsWith('-bundle')) {
    const k = nameKey(c.name); if (!sightings.has(k)) sightings.set(k, { name: c.name, at: [] });
    sightings.get(k).at.push(captureTime(cap.ts));
  }
  for (const [k, s] of sightings) {
    s.at.sort((a, b) => a - b);
    let run = null; const runs = [];
    for (const t of s.at) { if (!run || t - run.end > 45 * DAY) runs.push(run = { start: t, end: t }); else run.end = t; }
    for (const r of runs) {
      const covered = out.some(c => [c.name, ...c.aliases].some(n => nameKey(n) === k) && r.start >= c.start - 30 * DAY && r.end <= c.end + 30 * DAY);
      if (!covered) out.push({ name: s.name, aliases: [], machine: null, start: r.start, end: r.end, category: null, precision: 'sighting' });
    }
  }
  out.sort((a, b) => a.start - b.start || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  // 3. Observed periods: each capture with data covers 3.5 days either side. 'all' counts pages that
  //    list every live bundle; 'live' also counts single-bundle pages (title era).
  const spans = pick => {
    const pts = ok.filter(pick).map(c => captureTime(c.ts)).sort((a, b) => a - b), r = [];
    for (const t of pts) { const s = t - 3.5 * DAY, e = t + 3.5 * DAY; if (r.length && s <= r.at(-1)[1]) r.at(-1)[1] = Math.max(r.at(-1)[1], e); else r.push([s, e]); }
    return r.map(([s, e]) => [day(s), day(e)]);
  };
  const observed = { all: spans(c => c.mode === 'json'), live: spans(c => c.mode === 'json' || (c.mode === 'title' && !String(c.page).endsWith('-bundle'))) };
  return {
    campaigns: out.map(c => [c.name, c.aliases, c.machine, day(c.start), day(c.end), c.category, c.precision === 'window' ? 'w' : 's']),
    observed
  };
}

export const HEADER = `/* Humble Library: historical Humble Bundle campaign dates (generated; do not edit).

   Built by scripts/campaign-index/build.mjs from Common Crawl (commoncrawl.org) and Internet
   Archive (web.archive.org) captures of Humble Bundle's public pages. It holds factual campaign metadata only: bundle names,
   Humble's bundle identifiers, and campaign start and end dates. No page content, images or
   descriptions are included, and no personal purchase records. Humble Library uses these dates
   only to name download folders when no purchase date is known; it makes no network requests for
   them. "Humble Bundle" is a trademark of Humble Bundle, Inc.; see NOTICE.

   campaigns: [name, other names, identifier, start (UTC date), end (UTC date), category,
               precision: 'w' = stated campaign window, 's' = first and last capture showing it]
   observed:  periods covered by captures ('all' = pages listing every live bundle, 'live' = also
              pages naming only one live bundle). Outside them a campaign may be missing. */
`;

export function render(index, { builtAt }) {
  const lines = index.campaigns.map(c => '    ' + JSON.stringify(c));
  return HEADER + `(function (global) {
  'use strict';
  global.HumbleCampaignIndex = Object.freeze({
    format: 1,
    builtAt: ${JSON.stringify(builtAt)},
    observed: ${JSON.stringify(index.observed)},
    campaigns: [
${lines.join(',\n')}
    ]
  });
})(typeof globalThis !== 'undefined' ? globalThis : this);
`;
}
