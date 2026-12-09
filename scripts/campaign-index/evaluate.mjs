#!/usr/bin/env node
// Evaluates campaign dates against known purchase dates from an HB library export.
//
//   node scripts/campaign-index/evaluate.mjs <export.json> [--index campaign-index.js] [--out report.json] [--details details.jsonl]
//
// Ground truth: purchase dates of native purchases that HB's historical/native reconciliation
// associates with a historical order (excluding repeat purchases, whose pairing is arbitrary).
// Simulated fresh installation: the extension's own inventory code runs with the export's Library
// observations only (no historical orders), so every date it assigns comes from the campaign index
// or from Order History records in the export.
//
// The report holds aggregate figures only. --details writes one line per purchase, with names, for
// local review; keep it out of version control (it describes a personal library).
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2), opt = (k, d) => { const i = args.indexOf('--' + k); return i < 0 ? d : args[i + 1]; };
const exportPath = args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
if (!exportPath) { console.error('usage: evaluate.mjs <export.json> [--index file] [--out report.json] [--details file]'); process.exit(2); }
const DAY = 86400000;

function load(files) {
  const context = vm.createContext({ console, URL, TextEncoder, TextDecoder, Date, crypto: webcrypto, structuredClone });
  context.globalThis = context;
  for (const [name, file] of files) vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: name });
  return context;
}
const MODULES = ['library-entitlements.js', 'library-browser.js', 'download-paths.js', 'download-core.js', 'campaign-dates.js', 'download-humble.js'];
const ctx = load([['campaign-index.js', path.resolve(root, opt('index', 'campaign-index.js'))], ...MODULES.map(m => [m, path.join(root, m)])]);
const { HumbleLibraryBrowser: B, HumbleDownloads: H, HumbleCampaignIndex: I, HumbleCampaignDates: C } = ctx;

const d = JSON.parse(fs.readFileSync(exportPath, 'utf8'));
const scope = d.libraryEntitlements.scopes.find(s => s.localAccountId) ?? d.libraryEntitlements.scopes[0];
const account = scope.localAccountId;
// Ground truth from the full reconciliation.
const { groups } = B.reconcile(B.buildGroups({ items: d.items, purchaseSummaries: d.purchases, libraryEntitlements: d.libraryEntitlements, humbleAccountId: account }).groups);
const truth = new Map();
for (const g of groups) if (g.source === 'unified' && g.native?.parentId && g.historical?.purchasedAt != null) truth.set(g.native.parentId, { at: g.historical.purchasedAt, repeat: Boolean(g.evidence?.interchangeable) });
// Fresh installation: Library observations only.
const fresh = H.inventory({ humbleAccountId: account, libraryItems: [], purchaseSummaries: [], historicalLibraryItems: [], mediaTypeOverrides: {}, libraryEntitlements: d.libraryEntitlements });
const downloadable = fresh.purchases.filter(p => p.items.length);

const year = t => new Date(t).getUTCFullYear();
const rows = [];
for (const p of downloadable) {
  const t = truth.get(p.purchaseId), m = C.lookup(p.title, { notAfter: p.firstSeenAt });
  const r = { title: p.title, truth: t ? new Date(t.at).toISOString() : null, repeat: t?.repeat ?? false, source: p.dateSource, folderDate: p.folderDate, lookup: m.status, match: m.match ?? null, precision: m.precision ?? null, campaign: m.name ?? null, start: m.date ?? null, end: m.end ?? null };
  if (t && p.dateSource === 'campaign-date') {
    const start = Date.parse(m.date + 'T00:00:00Z'), end = Date.parse(m.end + 'T23:59:59Z');
    r.days = Math.round((t.at - start) / DAY);
    // Only a stated window bounds the sale; a sighting span covers the captures that saw it.
    r.inWindow = m.precision === 'window' ? t.at >= start - DAY && t.at <= end + DAY : null;
    // Wrong campaign: the purchase is far outside the campaign (before it, or long after it ended).
    const slack = m.precision === 'window' ? 3 : 45;
    r.wrong = t.at < start - slack * DAY || t.at > end + 60 * DAY;
  }
  rows.push(r);
}
const quant = l => { const s = [...l].sort((a, b) => a - b); const q = f => s.length ? s[Math.min(s.length - 1, Math.floor(s.length * f))] : null; return { n: s.length, p10: q(0.1), median: q(0.5), p90: q(0.9), min: s[0] ?? null, max: s.at(-1) ?? null }; };
function summary(list) {
  const scored = list.filter(r => r.truth && !r.repeat);
  const dated = scored.filter(r => r.source === 'campaign-date'), days = dated.map(r => r.days);
  return {
    purchases: scored.length,
    dated: dated.length, ambiguous: scored.filter(r => !r.source && r.lookup === 'ambiguous').length, unmatched: scored.filter(r => !r.source && r.lookup === 'none').length,
    otherSource: scored.filter(r => r.source && r.source !== 'campaign-date').length,
    byMatch: dated.reduce((o, r) => (o[r.match] = (o[r.match] ?? 0) + 1, o), {}),
    byPrecision: dated.reduce((o, r) => (o[r.precision] = (o[r.precision] ?? 0) + 1, o), {}),
    windowDated: dated.filter(r => r.precision === 'window').length, inWindow: dated.filter(r => r.inWindow === true).length, wrong: dated.filter(r => r.wrong).length,
    within: { d7: days.filter(x => Math.abs(x) <= 7).length, d30: days.filter(x => Math.abs(x) <= 30).length, d45: days.filter(x => Math.abs(x) <= 45).length, d90: days.filter(x => Math.abs(x) <= 90).length },
    sameYear: dated.filter(r => year(Date.parse(r.truth)) === year(Date.parse(r.start + 'T00:00:00Z'))).length,
    daysPurchaseAfterStart: quant(days)
  };
}
const byYear = {};
for (const r of rows.filter(r => r.truth && !r.repeat)) (byYear[year(Date.parse(r.truth))] ??= []).push(r);
// Index-level figures for name reuse and coverage.
const names = new Map();
for (const c of I.campaigns) for (const n of [c[0], ...c[1]]) { const k = C.key(n); const l = names.get(k) ?? []; if (!l.some(x => Math.abs(Date.parse(x) - Date.parse(c[3])) <= 10 * DAY)) l.push(c[3]); names.set(k, l); }
const reused = [...names.values()].filter(l => l.length > 1).length;
const covered = (spans, y) => { const a = Date.UTC(y, 0, 1), b = Math.min(Date.UTC(y + 1, 0, 1), Date.now()); let s = 0; for (const [f, t] of spans) { const x = Math.max(a, Date.parse(f)), z = Math.min(b, Date.parse(t) + DAY); if (z > x) s += z - x; } return b > a ? Math.round(100 * s / (b - a)) : null; };
const years = [...new Set(I.campaigns.map(c => +c[3].slice(0, 4)))].sort();
const report = {
  index: { builtAt: I.builtAt, campaigns: I.campaigns.length, windows: I.campaigns.filter(c => c[6] === 'w').length, sightings: I.campaigns.filter(c => c[6] === 's').length,
    byCategory: I.campaigns.reduce((o, c) => (o[c[5] ?? 'unknown'] = (o[c[5] ?? 'unknown'] ?? 0) + 1, o), {}),
    distinctNames: names.size, namesWithSeveralCampaigns: reused, reuseRate: +(reused / Math.max(1, names.size)).toFixed(4),
    coveragePercentByYear: Object.fromEntries(years.map(y => [y, { all: covered(I.observed.all, y), live: covered(I.observed.live, y) }])) },
  library: { downloadablePurchases: downloadable.length, withKnownDate: rows.filter(r => r.truth).length, repeatPurchases: rows.filter(r => r.repeat).length,
    freshInstallSources: downloadable.reduce((o, p) => (o[p.dateSource ?? 'none'] = (o[p.dateSource ?? 'none'] ?? 0) + 1, o), {}) },
  overall: summary(rows),
  byYear: Object.fromEntries(Object.entries(byYear).map(([y, l]) => [y, summary(l)])),
  repeats: (() => { const l = rows.filter(r => r.repeat); return { purchases: l.length, dated: l.filter(r => r.source === 'campaign-date').length, ambiguous: l.filter(r => r.lookup === 'ambiguous').length }; })()
};
const text = JSON.stringify(report, null, 1);
if (opt('out')) fs.writeFileSync(opt('out'), text); else console.log(text);
if (opt('details')) fs.writeFileSync(opt('details'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
