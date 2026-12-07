// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
// Independent limits for live download validation. Decides from what the browser and the file
// system report (native download starts, progress, files on disk, provider requests), never from
// the extension's own queue or history. Pure: observers feed events, the driver carries out the
// returned actions.
//
// Policy (all required; a validation run refuses to start without every limit):
//   maxStarts            native transfer starts of any kind, retries and duplicates included
//   maxDistinctFiles     distinct approved files started
//   maxTotalBytes        bytes received across all transfers (browser-reported or on disk, whichever is larger)
//   maxFileBytes         bytes for any one transfer
//   maxElapsedMs         wall time from the first observation
//   maxConcurrent        transfers in progress at once
//   maxRetriesPerFile    starts of one approved file beyond its first
//   maxRequestsPerMinute provider requests in any 60 s window
//   stallMs              a transfer in progress without new bytes for this long
//   destinations         absolute directories a transfer may be saved in (normalized, case-insensitive on Windows)
//   files                approved files: [{ name, maxBytes? }] by the exact file name requested
//   providerHosts        hosts whose requests are counted (for example www.humblebundle.com)

const REQUIRED = ['maxStarts', 'maxDistinctFiles', 'maxTotalBytes', 'maxFileBytes', 'maxElapsedMs', 'maxConcurrent', 'maxRetriesPerFile', 'maxRequestsPerMinute', 'stallMs'];

export function validatePolicy(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object') return { ok: false, errors: ['The policy must be an object.'] };
  for (const k of REQUIRED) if (!Number.isSafeInteger(raw[k]) || raw[k] < 0) errors.push(`${k} must be a non-negative integer.`);
  if (!Array.isArray(raw.destinations) || !raw.destinations.length || raw.destinations.some(d => typeof d !== 'string' || !/^(?:[A-Za-z]:[\\/]|\/)/u.test(d))) errors.push('destinations must list absolute directories.');
  if (!Array.isArray(raw.files) || !raw.files.length || raw.files.some(f => !f || typeof f.name !== 'string' || !f.name || /[\\/]/u.test(f.name) || f.maxBytes != null && !Number.isSafeInteger(f.maxBytes))) errors.push('files must list approved file names.');
  if (!Array.isArray(raw.providerHosts) || raw.providerHosts.some(h => typeof h !== 'string' || !/^[a-z0-9.-]+$/iu.test(h))) errors.push('providerHosts must list host names.');
  if (errors.length) return { ok: false, errors };
  return { ok: true, policy: { ...Object.fromEntries(REQUIRED.map(k => [k, raw[k]])), destinations: raw.destinations.map(normDir), files: raw.files.map(f => ({ name: f.name, maxBytes: f.maxBytes ?? null })), providerHosts: raw.providerHosts.map(h => h.toLowerCase()) } };
}

const windows = typeof process !== 'undefined' && process.platform === 'win32';
export function normDir(path) { let p = String(path).replace(/\\/gu, '/').replace(/\/+$/u, ''); return windows ? p.toLowerCase() : p; }
const normPath = p => { const n = String(p ?? '').replace(/\\/gu, '/'); return windows ? n.toLowerCase() : n; };
const baseName = p => String(p ?? '').replace(/\\/gu, '/').split('/').at(-1);
// Only the path of a URL is ever kept: signed query strings and fragments are dropped.
export function sanitizeUrl(url) { try { const u = new URL(url); return u.origin + u.pathname; } catch { return null; } }

export function createGuard(policy, { now = () => Date.now() } = {}) {
  const transfers = new Map(), startsByFile = new Map(), disk = new Map(), requests = [], violations = [], log = [];
  let firstAt = null, stopped = false, starts = 0;
  const record = (type, data) => { log.push({ at: new Date(now()).toISOString(), type, ...data }); };
  const violate = (code, detail) => { if (violations.some(v => v.code === code && JSON.stringify(v.detail) === JSON.stringify(detail))) return; violations.push({ code, detail, at: new Date(now()).toISOString() }); record('violation', { code, detail }); };
  const totalBytes = () => Math.max([...transfers.values()].reduce((s, t) => s + t.bytes, 0), [...disk.values()].reduce((s, b) => s + b, 0));
  function evaluate() {
    const t = now();
    if (firstAt !== null && t - firstAt > policy.maxElapsedMs) violate('elapsed', { ms: t - firstAt, limit: policy.maxElapsedMs });
    const active = [...transfers.values()].filter(x => x.state === 'in_progress');
    if (active.length > policy.maxConcurrent) violate('concurrent', { active: active.length, limit: policy.maxConcurrent });
    if (totalBytes() > policy.maxTotalBytes) violate('total-bytes', { bytes: totalBytes(), limit: policy.maxTotalBytes });
    for (const x of transfers.values()) {
      const limit = Math.min(policy.maxFileBytes, x.file?.maxBytes ?? Infinity);
      if (x.bytes > limit) violate('file-bytes', { id: x.id, name: x.name, bytes: x.bytes, limit });
      if (x.totalBytes != null && x.totalBytes > limit) violate('file-bytes-announced', { id: x.id, name: x.name, totalBytes: x.totalBytes, limit });
      if (x.state === 'in_progress' && t - x.lastProgressAt > policy.stallMs) violate('stalled', { id: x.id, name: x.name, ms: t - x.lastProgressAt });
    }
    for (const [path, bytes] of disk) if (bytes > policy.maxFileBytes) violate('disk-file-bytes', { name: baseName(path), bytes, limit: policy.maxFileBytes });
    const recent = requests.filter(r => t - r < 60000).length;
    if (recent > policy.maxRequestsPerMinute) violate('request-rate', { perMinute: recent, limit: policy.maxRequestsPerMinute });
    if (violations.length && !stopped) { stopped = true; record('stop', { reason: violations.map(v => v.code) }); }
    return { stop: stopped, violations: [...violations] };
  }
  return {
    // A native transfer started (any source the observer sees in this dedicated profile).
    start({ id, url, filename, path, owned = true }) {
      // A download this extension did not start (the person's own) is recorded, never counted or cancelled.
      if (!owned) { record('unrelated', { id: String(id), name: baseName(filename || path), url: sanitizeUrl(url) }); return evaluate(); }
      firstAt ??= now(); starts++;
      const name = baseName(filename || path), file = policy.files.find(f => f.name === name) ?? null;
      const x = { id: String(id), url: sanitizeUrl(url), name, path: path ? normPath(path) : null, file, state: 'in_progress', bytes: 0, totalBytes: null, startedAt: now(), lastProgressAt: now(), owned };
      transfers.set(x.id, x); record('start', { id: x.id, name, url: x.url, owned });
      if (starts > policy.maxStarts) violate('starts', { starts, limit: policy.maxStarts });
      // Anything not approved stops the run: another name, or a browser-renamed duplicate ("x (1).epub").
      if (!file) violate('unexpected-file', { id: x.id, name });
      else {
        const n = (startsByFile.get(file.name) ?? 0) + 1; startsByFile.set(file.name, n);
        if (n - 1 > policy.maxRetriesPerFile) violate('retries', { name: file.name, starts: n, limit: policy.maxRetriesPerFile });
        if (startsByFile.size > policy.maxDistinctFiles) violate('distinct-files', { files: startsByFile.size, limit: policy.maxDistinctFiles });
      }
      if (x.path) this.destination(x.id, x.path);
      return evaluate();
    },
    // The final path the browser chose (known at start in Firefox, later in Chrome).
    destination(id, path) {
      const x = transfers.get(String(id)); if (!x) return evaluate();
      x.path = normPath(path);
      if (baseName(path) !== x.name) { record('renamed', { id: x.id, requested: x.name, saved: baseName(path) }); if (!policy.files.some(f => f.name === baseName(path))) violate('unexpected-file', { id: x.id, name: baseName(path), requested: x.name }); }
      const dir = x.path.split('/').slice(0, -1).join('/');
      if (!policy.destinations.some(d => dir === d || dir.startsWith(d + '/'))) violate('destination', { id: x.id, name: x.name });
      return evaluate();
    },
    progress({ id, bytes, totalBytes = null, state = 'in_progress' }) {
      const x = transfers.get(String(id)); if (!x) return evaluate();
      if (bytes > x.bytes) { x.bytes = bytes; x.lastProgressAt = now(); }
      if (Number.isSafeInteger(totalBytes) && totalBytes > 0) x.totalBytes = totalBytes;
      if (state !== x.state) { x.state = state; record('state', { id: x.id, state, bytes: x.bytes }); }
      return evaluate();
    },
    // Bytes on disk for a file in an approved destination (including partial files), from the file system.
    disk(path, bytes) { disk.set(normPath(path), bytes); return evaluate(); },
    request(url) {
      let host = null; try { host = new URL(url).hostname.toLowerCase(); } catch {}
      if (host && policy.providerHosts.includes(host)) { requests.push(now()); record('request', { host }); }
      return evaluate();
    },
    // The extension's background or the manager restarted during the run.
    restart(what) { record('restart', { what }); violate('restart', { what }); return evaluate(); },
    // A person asked for the run to stop.
    emergency(reason) { record('emergency', { reason }); violate('emergency-stop', { reason }); return evaluate(); },
    tick: evaluate,
    get stopped() { return stopped; },
    summary() {
      return { starts, distinctFiles: startsByFile.size, startsByFile: Object.fromEntries(startsByFile), totalBytes: totalBytes(), transfers: [...transfers.values()].map(({ file, ...x }) => x),
        requests: requests.length, violations: [...violations], stopped, log: [...log] };
    }
  };
}
