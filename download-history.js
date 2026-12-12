// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
/* Provider-neutral portable download history: a versioned manifest of completed and verified
   files, its validation as untrusted input, and deterministic, additive merge planning.

   An exported manifest carries file identities, titles, expected names, sizes and checksums,
   intended paths, the names browsers assigned, completion evidence and location-scoped
   verification, with observation times. It never carries signed links, cookies, credentials, keys,
   browser download IDs, directory handles, absolute paths or provider references.

   Imported history is historical evidence from another installation. It never establishes that a
   file is present here, never authorizes a download, and never overwrites this installation's own
   records: it is kept per source, apart from local history. */
(function (global) {
  'use strict';
  const FORMAT = 'library-download-history', VERSION = 1;
  const LIMITS = Object.freeze({ bytes: 32 * 1024 * 1024, records: 200000, text: 300, path: 400, locations: 50, verifications: 20 });
  const KEY = /^[A-Za-z0-9][A-Za-z0-9:._~-]{0,199}$/u, TOKEN = /^[a-z0-9][a-z0-9_-]{0,31}$/u, DIGEST = /^[a-f0-9]{64}$/u, SOURCE = /^[A-Za-z0-9-]{8,64}$/u;
  const EVIDENCE = new Set(['browser-reported-complete', 'user-confirmed', 'imported']);
  const STATES = new Set(['located', 'mismatch', 'missing', 'ambiguous', 'probable', 'needs-checksum', 'unknown']);
  const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const text = (v, max = LIMITS.text) => typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, max) : null;
  const iso = v => typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
  const size = v => Number.isSafeInteger(v) && v >= 0 && v <= 2 ** 50 ? v : null;
  // A relative path inside a backup: no traversal, no absolute or drive paths, no control characters.
  function relativePath(v) {
    if (typeof v !== 'string' || !v || v.length > LIMITS.path) return null;
    const parts = v.replace(/\\/gu, '/').split('/');
    if (parts[0] === '' || /^[A-Za-z]:$/u.test(parts[0]) || parts.some(p => !p || p === '.' || p === '..' || /[\u0000-\u001f<>:"|?*]/u.test(p))) return null;
    return parts.join('/');
  }
  const fileName = v => { const p = relativePath(v); return p && !p.includes('/') ? p : null; };
  function checksums(v) {
    const out = {};
    if (!object(v)) return out;
    if (typeof v.md5 === 'string' && /^[a-f0-9]{32}$/iu.test(v.md5)) out.md5 = v.md5.toLowerCase();
    if (typeof v.sha1 === 'string' && /^[a-f0-9]{40}$/iu.test(v.sha1)) out.sha1 = v.sha1.toLowerCase();
    return out;
  }

  // ---------------------------------------------------------------- export
  // history: local completion records; verifications: location-scoped evidence; files: current
  // provider metadata by fileKey (for sizes and checksums); locations: { id, label }.
  function exportManifest({ provider, accountDigest, sourceId, generator, organization = null, history = [], verifications = [], files = new Map(), locations = [], exportedAt = new Date().toISOString() }) {
    const byFile = new Map();
    const record = key => {
      if (!byFile.has(key)) {
        const f = files.get(key) ?? {};
        byFile.set(key, { fileKey: key, purchaseId: f.purchaseId ?? null, itemId: f.itemId ?? null, purchaseTitle: f.purchaseTitle ?? null, itemTitle: f.itemTitle ?? null,
          format: f.format ?? null, fileName: f.fileName ?? null, expectedSize: f.expectedSize ?? null, checksums: checksums(f.checksums), intendedPath: null, actualName: null, nameDiffers: false, completion: null, verifications: [] });
      }
      return byFile.get(key);
    };
    for (const h of history) {
      const r = record(h.fileKey);
      Object.assign(r, { purchaseId: r.purchaseId ?? h.purchaseId ?? null, itemId: r.itemId ?? h.itemId ?? null, purchaseTitle: r.purchaseTitle ?? h.purchaseTitle ?? null, itemTitle: r.itemTitle ?? h.itemTitle ?? null,
        format: r.format ?? h.format ?? null, fileName: r.fileName ?? h.intendedName ?? null, expectedSize: r.expectedSize ?? h.expectedSize ?? null,
        intendedPath: h.intendedPath ?? null, actualName: h.actualName ?? null, nameDiffers: h.nameDiffers === true,
        completion: { evidence: h.evidence, completedAt: h.completedAt, bytes: h.bytes ?? null, sizeCheck: h.sizeCheck ?? 'unknown', signature: h.signature ?? null } });
    }
    const labels = new Map(locations.map(l => [l.id, l.label]));
    for (const v of verifications) {
      const r = record(v.fileKey);
      r.verifications.push({ location: labels.get(v.locationId) ?? 'Backup folder', state: v.state, relativePath: v.relativePath ?? null, size: v.size ?? 'unknown',
        checksum: v.checksum?.algorithm ? { algorithm: v.checksum.algorithm, result: v.checksum.result } : null, observedAt: v.observedAt, method: v.method ?? 'fresh',
        ...(iso(v.acceptedCopy?.acceptedAt) ? {userAcceptedAt: iso(v.acceptedCopy.acceptedAt)} : {}) });
    }
    return { format: FORMAT, version: VERSION, provider, exportedAt, generator: generator ?? null, source: { id: sourceId }, account: { digest: accountDigest },
      organization, locations: locations.map(l => ({ label: l.label })), records: [...byFile.values()] };
  }

  // ---------------------------------------------------------------- validation (untrusted input)
  // Returns { ok, error?, manifest: normalized, rejected: [{ index, reason }], duplicates, ignoredFields }.
  // Malformed records are rejected individually; a malformed manifest is refused as a whole.
  function validate(raw, { provider, maxBytes = LIMITS.bytes, maxRecords = LIMITS.records } = {}) {
    let data = raw;
    if (typeof raw === 'string') {
      if (raw.length > maxBytes) return { ok: false, error: 'too-large' };
      try { data = JSON.parse(raw); } catch { return { ok: false, error: 'not-json' }; }
    }
    if (!object(data) || data.format !== FORMAT) return { ok: false, error: 'not-a-history-file' };
    if (!Number.isInteger(data.version) || data.version < 1) return { ok: false, error: 'invalid-version' };
    if (data.version > VERSION) return { ok: false, error: 'newer-version' };
    if (data.provider !== provider) return { ok: false, error: 'other-provider' };
    if (!object(data.account) || !DIGEST.test(data.account.digest ?? '')) return { ok: false, error: 'no-account' };
    if (!object(data.source) || !SOURCE.test(data.source.id ?? '')) return { ok: false, error: 'no-source' };
    if (!Array.isArray(data.records)) return { ok: false, error: 'no-records' };
    if (data.records.length > maxRecords) return { ok: false, error: 'too-many-records' };
    const known = new Set(['format', 'version', 'provider', 'exportedAt', 'generator', 'source', 'account', 'organization', 'locations', 'records']);
    const ignoredFields = Object.keys(data).filter(k => !known.has(k)).slice(0, 20);
    const records = [], rejected = [], seen = new Map(); let duplicates = 0;
    data.records.forEach((r, index) => {
      const reject = reason => rejected.push({ index, reason });
      if (!object(r)) return reject('not-an-object');
      if (typeof r.fileKey !== 'string' || !KEY.test(r.fileKey)) return reject('invalid-file-identity');
      for (const k of ['purchaseId', 'itemId']) if (r[k] != null && (typeof r[k] !== 'string' || !KEY.test(r[k]))) return reject('invalid-' + k);
      const c = r.completion == null ? null : object(r.completion) && EVIDENCE.has(r.completion.evidence) && iso(r.completion.completedAt)
        ? { evidence: r.completion.evidence, completedAt: iso(r.completion.completedAt), bytes: size(r.completion.bytes), sizeCheck: ['matches-expected', 'differs-from-expected', 'unknown'].includes(r.completion.sizeCheck) ? r.completion.sizeCheck : 'unknown',
            signature: typeof r.completion.signature === 'string' && /^(?:md5:[a-f0-9]{32}|sha1:[a-f0-9]{40}|size:\d{1,16})$/u.test(r.completion.signature) ? r.completion.signature : null } : undefined;
      if (c === undefined) return reject('invalid-completion');
      if (r.intendedPath != null && !relativePath(r.intendedPath)) return reject('unsafe-path');
      if (r.actualName != null && !fileName(r.actualName)) return reject('unsafe-name');
      if (r.fileName != null && !fileName(r.fileName)) return reject('unsafe-name');
      if (r.expectedSize != null && size(r.expectedSize) === null) return reject('invalid-size');
      const verifications = [];
      for (const v of Array.isArray(r.verifications) ? r.verifications.slice(0, LIMITS.verifications) : []) {
        if (!object(v) || !STATES.has(v.state) || !iso(v.observedAt) || v.relativePath != null && !relativePath(v.relativePath)) return reject('invalid-verification');
        verifications.push({ location: text(v.location, 80) ?? 'Backup folder', state: v.state, relativePath: v.relativePath ?? null, size: ['match', 'mismatch', 'unknown'].includes(v.size) ? v.size : 'unknown',
          checksum: object(v.checksum) && ['md5', 'sha1'].includes(v.checksum.algorithm) && ['match', 'mismatch'].includes(v.checksum.result) ? { algorithm: v.checksum.algorithm, result: v.checksum.result } : null,
          observedAt: iso(v.observedAt), method: v.method === 'reused' ? 'reused' : 'fresh',
          ...(iso(v.userAcceptedAt) ? {userAcceptedAt: iso(v.userAcceptedAt)} : {}) });
      }
      if (rejected.at(-1)?.index === index) return;
      const n = { fileKey: r.fileKey, purchaseId: r.purchaseId ?? null, itemId: r.itemId ?? null, purchaseTitle: text(r.purchaseTitle), itemTitle: text(r.itemTitle),
        format: typeof r.format === 'string' && /^[a-z0-9]{1,12}$/u.test(r.format) ? r.format : null, fileName: r.fileName ?? null, expectedSize: size(r.expectedSize),
        checksums: checksums(r.checksums), intendedPath: r.intendedPath ?? null, actualName: r.actualName ?? null, nameDiffers: r.nameDiffers === true, completion: c, verifications };
      // A file listed twice: identical copies are one record; differing copies are a conflict.
      if (seen.has(n.fileKey)) { duplicates++; if (JSON.stringify(seen.get(n.fileKey)) !== JSON.stringify(n)) { rejected.push({ index, reason: 'conflicting-duplicate' }); records.splice(records.findIndex(x => x.fileKey === n.fileKey), 1, { ...seen.get(n.fileKey), conflict: 'duplicate-in-manifest' }); } return; }
      seen.set(n.fileKey, n); records.push(n);
    });
    return { ok: true, manifest: { provider: data.provider, exportedAt: iso(data.exportedAt), sourceId: data.source.id, accountDigest: data.account.digest, generator: object(data.generator) ? { name: text(data.generator.name, 80), version: text(data.generator.version, 40) } : null, records },
      rejected, duplicates, ignoredFields };
  }

  // ---------------------------------------------------------------- account association
  // Which account a history belongs to. The account digest is derived from the provider's own
  // account identifiers, so every installation of one account (another browser, a reinstall) shares
  // it. A history with another digest belongs to another account: it is refused. Matching files
  // never show that two accounts belong to the same person (customers of the same bundle receive
  // identical files), so the overlap is only reported.
  function association(manifest, { accountDigest, localFiles }) {
    if (manifest.accountDigest === accountDigest) return { status: 'same-account', overlap: null };
    let known = 0, agree = 0;
    for (const r of manifest.records) {
      const f = localFiles.get(r.fileKey); if (!f) continue; known++;
      if ((r.checksums.md5 && r.checksums.md5 === f.checksums?.md5) || (r.checksums.sha1 && r.checksums.sha1 === f.checksums?.sha1) || (r.expectedSize != null && r.expectedSize === f.expectedSize)) agree++;
    }
    return { status: 'other-account', overlap: { records: manifest.records.length, known, agree } };
  }

  // ---------------------------------------------------------------- merge planning
  // Deterministic and additive. existing: Map fileKey -> stored import from the same source.
  // localFiles: current provider metadata here. Returns operations and the review counts.
  function plan(manifest, { existing = new Map(), localFiles = new Map(), localHistory = new Map() } = {}) {
    const ops = [], counts = { accepted: 0, present: 0, updated: 0, conflicting: 0, unmatched: 0, needsVerification: 0 };
    for (const r of manifest.records) {
      const f = localFiles.get(r.fileKey);
      // Conflicting facts: the manifest describes different contents than the provider lists here.
      const conflict = r.conflict ?? (f && ((r.checksums.md5 && f.checksums?.md5 && r.checksums.md5 !== f.checksums.md5) || (r.checksums.sha1 && f.checksums?.sha1 && r.checksums.sha1 !== f.checksums.sha1) ||
        (!r.checksums.md5 && !r.checksums.sha1 && r.expectedSize != null && f.expectedSize != null && r.expectedSize !== f.expectedSize)) ? 'different-file-version' : null);
      const value = { fileKey: r.fileKey, sourceId: manifest.sourceId, exportedAt: manifest.exportedAt, record: r, conflict, matched: Boolean(f) };
      const prior = existing.get(r.fileKey);
      if (prior && JSON.stringify(prior.record) === JSON.stringify(r) && prior.conflict === conflict) { counts.present++; continue; }
      // The same source's statement replaces its older one only if it is at least as recent.
      if (prior && prior.exportedAt && manifest.exportedAt && prior.exportedAt > manifest.exportedAt) { counts.present++; continue; }
      ops.push(value);
      if (prior) counts.updated++; else counts.accepted++;
      if (conflict) counts.conflicting++;
      if (!f) counts.unmatched++;
      // Imported history is never local presence: anything not already recorded here needs checking.
      if (!localHistory.has(r.fileKey)) counts.needsVerification++;
    }
    return { ops, counts };
  }

  global.LibraryDownloadHistory = Object.freeze({ FORMAT, VERSION, LIMITS, exportManifest, validate, association, plan, relativePath });
})(globalThis);
