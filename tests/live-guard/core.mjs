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
//
// A metadata-only run sets maxStarts and maxDistinctFiles to 0 and lists no files: any native start
// then stops it. Optional fields for such runs:
//   countUnrelated       a download the extension did not start also counts as a start (default false)
//   stopOnRestart        a background restart stops the run (default true)
//   automated            limits for requests the extension itself makes to provider hosts:
//     budget             requests in the current phase, redirect hops and retries included
//     minSpacingMs       least time between two automated requests
//     maxInFlight        automated requests in progress at once
//     stopStatuses       response statuses that stop the run (for example 401, 403, 429, 503)
//     maxServerErrors    5xx responses to automated requests before the run stops
//   blockedHosts         hosts no request may reach (download hosts in a run that downloads nothing)
//   signing              a single explicit POST allowance for a purchase path and phase

const REQUIRED =['maxStarts', 'maxDistinctFiles', 'maxTotalBytes', 'maxFileBytes', 'maxElapsedMs', 'maxConcurrent', 'maxRetriesPerFile', 'maxRequestsPerMinute', 'stallMs'];

export function validatePolicy(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object') return { ok: false, errors: ['The policy must be an object.'] };
  for (const k of REQUIRED) if (!Number.isSafeInteger(raw[k]) || raw[k] < 0) errors.push(`${k} must be a non-negative integer.`);
  if (!Array.isArray(raw.destinations) || !raw.destinations.length || raw.destinations.some(d => typeof d !== 'string' || !/^(?:[A-Za-z]:[\\/]|\/)/u.test(d))) errors.push('destinations must list absolute directories.');
  // No approved file is valid only when nothing may start.
  const none = raw.maxStarts === 0 && raw.maxDistinctFiles === 0;
  if (!Array.isArray(raw.files) || !raw.files.length && !none || raw.files.some(f => !f || typeof f.name !== 'string' || !f.name || /[\\/]/u.test(f.name) || f.maxBytes != null && !Number.isSafeInteger(f.maxBytes))) errors.push('files must list approved file names.');
  const hosts = v => Array.isArray(v) && !v.some(h => typeof h !== 'string' || !/^[a-z0-9.-]+$/iu.test(h));
  if (!hosts(raw.providerHosts)) errors.push('providerHosts must list host names.');
  if (raw.blockedHosts !== undefined && !hosts(raw.blockedHosts)) errors.push('blockedHosts must list host names.');
  for (const k of ['countUnrelated', 'stopOnRestart']) if (raw[k] !== undefined && typeof raw[k] !== 'boolean') errors.push(`${k} must be true or false.`);
  const signing = raw.signing;
  if (signing !== undefined && (!signing || typeof signing.phase !== 'string' || !signing.phase ||
      !/^https:\/\/www\.humblebundle\.com\/home\/library\/[A-Za-z0-9_-]+$/u.test(signing.url))) errors.push('Invalid signing allowance.');
  const a = raw.automated;
  if (a !== undefined) {
    if (!a || typeof a !== 'object') errors.push('automated must be an object.');
    else {
      for (const k of ['budget', 'minSpacingMs', 'maxInFlight', 'maxServerErrors']) if (!Number.isSafeInteger(a[k]) || a[k] < 0) errors.push(`automated.${k} must be a non-negative integer.`);
      if (!Array.isArray(a.stopStatuses) || a.stopStatuses.some(s => !Number.isSafeInteger(s))) errors.push('automated.stopStatuses must list status codes.');
    }
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, policy: { ...Object.fromEntries(REQUIRED.map(k => [k, raw[k]])), destinations: raw.destinations.map(normDir), files: raw.files.map(f => ({ name: f.name, maxBytes: f.maxBytes ?? null })), providerHosts: raw.providerHosts.map(h => h.toLowerCase()),
    blockedHosts: (raw.blockedHosts ?? []).map(h => h.toLowerCase()), countUnrelated: raw.countUnrelated === true, stopOnRestart: raw.stopOnRestart !== false,
    signing: signing ? { phase: signing.phase, url: signing.url } : null,
    automated: a ? { budget: a.budget, minSpacingMs: a.minSpacingMs, maxInFlight: a.maxInFlight, maxServerErrors: a.maxServerErrors, stopStatuses: [...a.stopStatuses] } : null } };
}
const hostOf = url => { try { return new URL(url).hostname.toLowerCase(); } catch { return null; } };
const blocked = (policy, host) => Boolean(host) && policy.blockedHosts.some(b => host === b || host.endsWith('.' + b));

const windows = typeof process !== 'undefined' && process.platform === 'win32';
export function normDir(path) { let p = String(path).replace(/\\/gu, '/').replace(/\/+$/u, ''); return windows ? p.toLowerCase() : p; }
const normPath = p => { const n = String(p ?? '').replace(/\\/gu, '/'); return windows ? n.toLowerCase() : n; };
const baseName = p => String(p ?? '').replace(/\\/gu, '/').split('/').at(-1);
// Only the path of a URL is ever kept: signed query strings and fragments are dropped.
export function sanitizeUrl(url) { try { const u = new URL(url); return u.origin + u.pathname; } catch { return null; } }

export function createGuard(policy, { now = () => Date.now() } = {}) {
  const transfers = new Map(), startsByFile = new Map(), disk = new Map(), requests = [], violations = [], log = [];
  let firstAt = null, stopped = false, starts = 0;
  // Automated provider requests (made by the extension, not by the page or a person), per phase.
  const traffic = { phase: 'initial', budget: policy.automated?.budget ?? null, phases: {}, inFlight: new Set(), lastAt: null, minGapMs: null, serverErrors: 0, blockedHosts: 0, signing: 0 };
  const phaseTally = () => traffic.phases[traffic.phase] ??= { automated: 0, hops: 0, page: 0, byScript: {}, statuses: {}, pageStatuses: {} };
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
      // A download this extension did not start (the person's own) is recorded, never cancelled; it
      // counts as a start only in a run that allows none at all (countUnrelated).
      if (!owned) { record('unrelated', { id: String(id), name: baseName(filename || path), url: sanitizeUrl(url) }); if (!policy.countUnrelated) return evaluate(); }
      firstAt ??= now(); starts++;
      const name = baseName(filename || path), file = policy.files.find(f => f.name === name) ?? null;
      const x = { id: String(id), url: sanitizeUrl(url), name, path: null, file, state: 'in_progress', bytes: 0, totalBytes: null, startedAt: now(), lastProgressAt: now(), owned };
      transfers.set(x.id, x); record('start', { id: x.id, name, url: x.url, owned });
      if (starts > policy.maxStarts) violate('starts', { starts, limit: policy.maxStarts });
      // Anything not approved stops the run: another name, or a browser-renamed duplicate ("x (1).epub").
      if (!file) violate('unexpected-file', { id: x.id, name });
      else {
        const n = (startsByFile.get(file.name) ?? 0) + 1; startsByFile.set(file.name, n);
        if (n - 1 > policy.maxRetriesPerFile) violate('retries', { name: file.name, starts: n, limit: policy.maxRetriesPerFile });
        if (startsByFile.size > policy.maxDistinctFiles) violate('distinct-files', { files: startsByFile.size, limit: policy.maxDistinctFiles });
      }
      if (path) this.destination(x.id, path);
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
    // A browser often renames its temporary file at completion. Count the current directory
    // snapshot, so a vanished temporary name is not added to the same file's final size.
    diskSnapshot(files) {
      disk.clear();
      for (const [path, bytes] of files) disk.set(normPath(path), bytes);
      return evaluate();
    },
    request(url) {
      let host = null; try { host = new URL(url).hostname.toLowerCase(); } catch {}
      if (host && policy.providerHosts.includes(host)) { requests.push(now()); record('request', { host }); }
      return evaluate();
    },
    // The extension's background or the manager restarted during the run.
    restart(what) { record('restart', { what }); if (policy.stopOnRestart) violate('restart', { what }); return evaluate(); },
    // The operation now running (for example ownership-sync, metadata); budget: its automated request limit.
    phase(name, budget = policy.automated?.budget ?? null) { traffic.phase = String(name); traffic.budget = budget; phaseTally(); record('phase', { name: traffic.phase, budget }); return evaluate(); },
    // One HTTP request seen by the browser. automated: the extension's own code made it. hop: a
    // redirect of a request already counted. signing: a request for a signed download link. at: the
    // browser's own time of the request in ms (events are read in batches, so arrival time is not used).
    providerRequest({ id, url, method = 'GET', automated = false, script = null, hop = false, signing = false, at = now() }) {
      const host = hostOf(url), path = sanitizeUrl(url);
      if (blocked(policy, host)) { traffic.blockedHosts++; violate('blocked-host', { host, automated, path }); }
      if (signing) {
        traffic.signing++;
        const allowed = policy.signing;
        if (traffic.signing !== 1 || !allowed || !automated || hop || method !== 'POST' || url !== allowed.url || traffic.phase !== allowed.phase)
          violate('signing-attempt', { automated, method, path });
      }
      if (!host || !policy.providerHosts.includes(host)) return evaluate();
      const p = phaseTally();
      if (!automated) { p.page++; return evaluate(); }
      p.automated++; if (hop) p.hops++; p.byScript[script ?? '(unknown)'] = (p.byScript[script ?? '(unknown)'] ?? 0) + 1;
      requests.push(now()); record('automated-request', { phase: traffic.phase, method, path, script, hop });
      const a = policy.automated;
      if (a) {
        if (!hop) {
          if (traffic.lastAt !== null) { const gap = at - traffic.lastAt; traffic.minGapMs = traffic.minGapMs === null ? gap : Math.min(traffic.minGapMs, gap); if (gap < a.minSpacingMs) violate('automated-spacing', { gapMs: Math.round(gap), limit: a.minSpacingMs, path }); }
          if (traffic.inFlight.size >= a.maxInFlight) violate('automated-in-flight', { inFlight: traffic.inFlight.size + 1, limit: a.maxInFlight, path });
          traffic.lastAt = at;
        }
        if (traffic.budget !== null && p.automated > traffic.budget) violate('automated-budget', { phase: traffic.phase, requests: p.automated, limit: traffic.budget });
      }
      traffic.inFlight.add(String(id));
      return evaluate();
    },
    providerResponse({ id, url, status, automated = false, location = null }) {
      const host = hostOf(url); if (!host || !policy.providerHosts.includes(host)) return evaluate();
      const p = phaseTally(), into = automated ? p.statuses : p.pageStatuses; into[status] = (into[status] ?? 0) + 1;
      if (!automated) { if (status === 429) violate('provider-status', { status, automated, path: sanitizeUrl(url) }); return evaluate(); }
      const a = policy.automated;
      if (a?.stopStatuses.includes(status)) violate('provider-status', { status, automated, path: sanitizeUrl(url) });
      if (status >= 500 && ++traffic.serverErrors >= (a?.maxServerErrors ?? Infinity)) violate('server-errors', { count: traffic.serverErrors });
      if (status >= 300 && status < 400 && /\/(?:login|signin|sign-in)\b/iu.test(String(location ?? ''))) violate('signed-out', { status, path: sanitizeUrl(url) });
      return evaluate();
    },
    providerDone(id) { traffic.inFlight.delete(String(id)); return evaluate(); },
    // A person asked for the run to stop.
    emergency(reason) { record('emergency', { reason }); violate('emergency-stop', { reason }); return evaluate(); },
    tick: evaluate,
    get stopped() { return stopped; },
    summary() {
      return { starts, distinctFiles: startsByFile.size, startsByFile: Object.fromEntries(startsByFile), totalBytes: totalBytes(), transfers: [...transfers.values()].map(({ file, ...x }) => x),
        requests: requests.length, violations: [...violations], stopped, log: [...log],
        traffic: { phase: traffic.phase, budget: traffic.budget, phases: JSON.parse(JSON.stringify(traffic.phases)), inFlight: traffic.inFlight.size, minGapMs: traffic.minGapMs, serverErrors: traffic.serverErrors, blockedHosts: traffic.blockedHosts, signing: traffic.signing } };
    }
  };
}
