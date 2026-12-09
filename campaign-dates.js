// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
/* Approximate folder dates from Humble Bundle campaign dates (campaign-index.js, packaged with the
   extension; no network requests). A purchase is matched by its bundle name only, so the result is
   the start of the bundle's sale, never a purchase date: it names download folders when no
   purchase date is known and is not shown or stored as a purchase date.

   A name gets a date only when the index associates it with exactly one campaign:
   - the full name first (case, punctuation and "&"/"and" ignored);
   - otherwise the name without its "Humble ... Bundle:" prefix and a trailing "presented by"
     publisher, when what remains is long enough and belongs to one campaign. A plain "by ..." is
     kept: it is often part of the bundle's own name ("Science Fiction by REAL Scientists");
   - a name the index holds for campaigns starting more than 10 days apart (a rerun under the same
     name) is ambiguous and gets no date;
   - a campaign that started after the purchase was first found cannot be its campaign.
   The index cannot prove that a name was never reused: periods the archive did not capture may
   hide a rerun. The index's observed periods are kept for that assessment. */
(function (global) {
  'use strict';
  const DAY = 86400000;
  const key = s => String(s ?? '').normalize('NFKC').toLowerCase()
    .replace(/[‘’ʼ'`"“”]/gu, '').replace(/&/gu, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const core = s => key(s)
    .replace(/^humble\s+(?:[\p{L}\p{N}]+\s+){0,3}?bundle\s+/u, '')
    .replace(/\s+presented\s+by\s+[\p{L}\p{N} ]+$/u, '')
    .replace(/\s+bundle$/u, '').trim();
  // The distinctive part must say enough to identify one campaign on its own.
  const distinctive = k => k.length >= 10 && k.split(' ').length >= 2;

  const built = new WeakMap();
  function prepare(index) {
    let p = built.get(index);
    if (p) return p;
    const byName = new Map(), byCore = new Map();
    const add = (m, k, c) => { if (!k) return; const l = m.get(k); if (l) { if (!l.includes(c)) l.push(c); } else m.set(k, [c]); };
    for (const row of index?.campaigns ?? []) {
      const [name, aliases, machine, start, end, category, precision] = row;
      const c = { name, machine, start, end, category, precision: precision === 'w' ? 'window' : 'sighting', t: Date.parse(start + 'T00:00:00Z') };
      if (!Number.isFinite(c.t)) continue;
      for (const n of [name, ...(aliases ?? [])]) { add(byName, key(n), c); const k = core(n); if (distinctive(k)) add(byCore, k, c); }
    }
    p = { byName, byCore, memo: new Map() };
    built.set(index, p);
    return p;
  }
  // Entries for one campaign seen in several forms (an identifier and a title, say) start within
  // 10 days of each other; anything further apart is a separate campaign.
  function campaigns(list) {
    const out = [];
    for (const c of [...list].sort((a, b) => a.t - b.t)) {
      const same = out.find(x => Math.abs(x.t - c.t) <= 10 * DAY);
      if (!same) out.push(c);
      else if (same.precision !== 'window' && c.precision === 'window') out[out.indexOf(same)] = c;
    }
    return out;
  }

  // title: the purchase's bundle name. options.notAfter: ISO time the purchase was first found.
  // Returns { status: 'dated', date, end, name, precision, match } | { status: 'ambiguous', count }
  // | { status: 'none' }.
  function lookup(title, { index = global.HumbleCampaignIndex, notAfter = null } = {}) {
    if (!index || typeof title !== 'string' || !title.trim()) return { status: 'none' };
    const p = prepare(index), limit = notAfter ? Date.parse(notAfter) : NaN;
    const memoKey = title + '\u0000' + (Number.isFinite(limit) ? Math.floor(limit / DAY) : '');
    if (p.memo.has(memoKey)) return p.memo.get(memoKey);
    let result = { status: 'none' };
    for (const [match, list] of [['name', p.byName.get(key(title))], ['core', distinctive(core(title)) ? p.byCore.get(core(title)) : null]]) {
      if (!list?.length) continue;
      const found = campaigns(list).filter(c => !Number.isFinite(limit) || c.t <= limit + DAY);
      if (found.length > 1) { result = { status: 'ambiguous', count: found.length }; break; }
      if (found.length === 1) { const c = found[0]; result = { status: 'dated', date: c.start, end: c.end, name: c.name, precision: c.precision, match }; }
      // A full-name match decides, even when its campaign is excluded: a similar name is weaker.
      break;
    }
    if (p.memo.size > 20000) p.memo.clear();
    p.memo.set(memoKey, result);
    return result;
  }

  global.HumbleCampaignDates = Object.freeze({ lookup, key, core });
})(typeof globalThis !== 'undefined' ? globalThis : this);
