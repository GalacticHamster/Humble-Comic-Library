// Extracts campaign facts (bundle name, identifier, start and end) from one archived Humble landing
// page. Only these facts leave this module; page text, images and descriptions are discarded.
//
// Page formats seen in archived captures:
//   2019 onwards  <script type="application/json"> blocks (landingPage-json-data) listing every live
//                 bundle with tile_name, machine_name, "start_date|datetime" and "end_date|datetime".
//   2015-2018     JavaScript models (window.models.* = {...}) with human_name/machine_name and
//                 "start"/"end", and countdown timers: var timing = {"start": <epoch>, "end": <epoch>}.
//   2014          the live bundle's name in <title> and the countdown timer above.
// Times without a zone are UTC (Humble's campaign times, e.g. 18:00:00).

const NAME_KEYS = ['tile_name', 'human_name', 'tile_short_name'];
const START_KEYS = ['start_date|datetime', 'start_date', 'start_datetime', 'start'];
const END_KEYS = ['end_date|datetime', 'end_date', 'end_datetime', 'end'];
const DAY = 86400000;

export function toTime(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e11 ? v * 1000 : v;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(v)) return null;
  const s = /[zZ]|[+-]\d{2}:?\d{2}$/.test(v) || v.length === 10 ? v : v + 'Z';
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}
export const captureTime = ts => Date.UTC(+ts.slice(0, 4), +ts.slice(4, 6) - 1, +ts.slice(6, 8), +ts.slice(8, 10) || 0, +ts.slice(10, 12) || 0);

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export const decodeEntities = s => String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (m, e) => e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENTITIES[e.toLowerCase()] ?? m);
const clean = s => decodeEntities(String(s ?? '')).replace(/\s+/gu, ' ').trim();

// The end of a JSON-like value starting at text[i] ('{' or '['), skipping string contents.
function balancedEnd(text, i, limit = 4_000_000) {
  const open = text[i], close = open === '{' ? '}' : ']';
  let depth = 0, q = null;
  for (let j = i; j < text.length && j - i < limit; j++) {
    const c = text[j];
    if (q) { if (c === '\\') j++; else if (c === q) q = null; continue; }
    if (c === '"') q = c;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return j;
  }
  return -1;
}
function* jsonValues(html) {
  for (const m of html.matchAll(/<script\b[^>]*type=["']application\/(?:ld\+)?json["'][^>]*>([\s\S]*?)<\/script>/giu)) {
    try { yield JSON.parse(m[1]); } catch { /* not JSON */ }
  }
  // Object and array literals assigned in scripts (window.models.x = {...}; var timing = {...};
  // var mosaic = [...] on 2018 home pages).
  for (const m of html.matchAll(/=\s*([{[])/gu)) {
    const i = m.index + m[0].length - 1, j = balancedEnd(html, i);
    if (j < 0 || j - i < 10) continue;
    try { yield JSON.parse(html.slice(i, j + 1)); } catch { /* not JSON */ }
  }
}
const first = (o, keys) => { for (const k of keys) if (o[k] != null && o[k] !== '') return o[k]; return null; };

function collect(value, out, depth = 0) {
  if (depth > 40 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) { for (const v of value) collect(v, out, depth + 1); return; }
  const name = first(value, NAME_KEYS), machine = typeof value.machine_name === 'string' ? value.machine_name : null;
  const generic = value['start_date|datetime'] === undefined && value.start_date === undefined;
  // Plain "start"/"end" keys count only on an object that is clearly a bundle.
  if (typeof name === 'string' && (!generic || machine || value.pretty_path || value.product_url)) {
    const start = toTime(first(value, START_KEYS)), end = toTime(first(value, END_KEYS));
    const aliases = [...new Set(['tile_name', 'human_name'].map(k => value[k]).filter(v => typeof v === 'string' && v.trim()).map(clean))].filter(v => v !== clean(name));
    if (start !== null || end !== null) out.push({ name: clean(name), aliases, machine, start, end, category: first(value, ['tile_stamp', 'media_type', 'category']), url: first(value, ['product_url', 'pretty_path']) });
  }
  for (const v of Object.values(value)) if (v && typeof v === 'object') collect(v, out, depth + 1);
}

// The live bundle named by the page title (2014-2018 landing pages), or null.
export function titleBundle(html) {
  const raw = (/<title[^>]*>([^<]{1,300})<\/title>/iu.exec(html) ?? [])[1];
  if (!raw) return null;
  const name = clean(raw).replace(/\s*\((?:pay what you want|name your price)[^)]*\)\s*$/iu, '').replace(/\s*[|–-]\s*Humble Bundle\s*$/iu, '').replace(/^the\s+(?=humble\b)/iu, '').trim();
  // The store's own title ("Humble Bundle | ...", "Humble Bundle - ...") names no bundle.
  if (/^humble bundle\s*(?:$|[|–:-])/iu.test(name)) return null;
  return /^humble\b/iu.test(name) && /\bbundle\b/iu.test(name) && name.length > 12 ? name : null;
}

// Returns { mode: 'json' | 'title' | 'none', campaigns: [{ name, machine, start, end, category, url, precision }] }.
// precision: 'window' (the page states the campaign's start and end) or 'sighting' (the page only
// shows the bundle as live at the capture time).
export function extract(html, ts) {
  const at = captureTime(ts), found = [];
  for (const v of jsonValues(html)) collect(v, found);
  const byKey = new Map();
  for (const c of found) {
    // 2018 pages list live bundles with an end date only: on sale at the capture time (a sighting;
    // no start is inferred from the end).
    if (c.start === null && c.end !== null && c.machine && c.end >= at - DAY) {
      const k = c.machine + '|seen';
      if (!byKey.has(k)) byKey.set(k, { ...c, start: at, end: at, precision: 'sighting' });
      continue;
    }
    if (c.start === null || c.end === null || c.end < c.start || c.end - c.start > 400 * DAY) continue;
    const k = (c.machine ?? c.name) + '|' + Math.round(c.start / DAY);
    if (!byKey.has(k)) byKey.set(k, { ...c, precision: 'window' });
  }
  const title = titleBundle(html);
  if (title) {
    const sameName = [...byKey.values()].some(c => c.name.toLowerCase() === title.toLowerCase());
    if (!sameName) {
      // The page's own countdown: the first timer whose window contains the capture time.
      let window = null;
      for (const m of html.matchAll(/timing\s*=\s*\{\s*"start"\s*:\s*(\d{9,13})\s*,\s*"end"\s*:\s*(\d{9,13})\s*\}/gu)) {
        const s = toTime(+m[1]), e = toTime(+m[2]);
        if (s <= at + DAY && at <= e + DAY && e - s <= 120 * DAY) { window = { start: s, end: e }; break; }
      }
      const c = { name: title, aliases: [], machine: null, start: window?.start ?? at, end: window?.end ?? at, category: null, url: null, precision: window ? 'window' : 'sighting' };
      byKey.set('title|' + title, c);
    }
  }
  const campaigns = [...byKey.values()];
  // 'json': the page lists the live bundles (several with Humble identifiers).
  const mode = campaigns.filter(c => c.machine).length > 1 ? 'json' : campaigns.length ? 'title' : 'none';
  return { mode, campaigns };
}
