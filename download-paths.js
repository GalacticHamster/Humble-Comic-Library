// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
/* Provider-neutral download paths: sanitization, organization policies, folder naming, dates and
   file naming. Pure functions; no storage, provider or browser access.

   A path is relative to the browser's download folder. Extensions cannot choose an absolute
   destination: the browser decides the base folder, and every segment here is made safe for
   Chrome and Firefox on Windows, macOS and Linux. */
(function (global) {
  'use strict';
  const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);

  // 64-bit FNV-1a as 16 hex characters: stable short suffixes only, never identity or integrity.
  function hash(value) {
    let h = 0xcbf29ce484222325n;
    for (const byte of new TextEncoder().encode(String(value))) { h ^= BigInt(byte); h = (h * 0x100000001b3n) & 0xffffffffffffffffn; }
    return h.toString(16).padStart(16, '0');
  }

  // ---------------------------------------------------------------- sanitization
  // Relative path limits. The browser's download folder comes before these 200 characters, which
  // leaves room under Windows' 260-character limit for a typical "C:\Users\<name>\Downloads\".
  const LIMITS = Object.freeze({ segment: 100, file: 150, path: 200 });
  const RESERVED = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/iu;
  const SHORTCUT = /^(?:lnk|local|url|scf|desktop|webloc|inetloc)$/iu;
  const codePoints = (s, max) => { const cp = [...s]; return cp.length > max ? cp.slice(0, max).join('') : s; };
  function segment(raw, { max = LIMITS.segment, fallback = 'Untitled' } = {}) {
    let s = typeof raw === 'string' ? raw : '';
    s = s.normalize('NFC').replace(/[\ud800-\udfff]/gu, '_'); // with the u flag only lone surrogates match
    s = s.replace(/[\p{Cc}\p{Cf}\p{Co}]+/gu, ' ').replace(/[<>:"/\\|?*]/gu, '_').replace(/\s+/gu, ' ').trim();
    s = s.replace(/^[.\s]+/u, '').replace(/[.\s]+$/u, '');
    if (!s) s = fallback;
    if (RESERVED.test(s.split('.')[0].trim())) s = '_' + s;
    s = codePoints(s, max).replace(/[.\s]+$/u, '');
    return s || fallback;
  }
  // Splits a provider file name into stem and extension. The extension is kept exactly (case
  // included): naming styles change stems only.
  function splitName(raw) {
    const base = (typeof raw === 'string' ? raw : '').split(/[\\/]/u).filter(Boolean).at(-1) ?? '';
    const m = /^(.*?)(?:\.([A-Za-z0-9]{1,10}))?$/su.exec(base.trim());
    let stem = m?.[1] ?? '', ext = m?.[2] ?? '';
    if (!stem && ext) { stem = ext; ext = ''; }
    if (ext && SHORTCUT.test(ext)) { stem = stem + '_' + ext; ext = ''; }
    return { stem, ext };
  }
  function fileName(raw, { max = LIMITS.file, fallback = 'download' } = {}) {
    const { stem, ext } = splitName(raw);
    const s = segment(stem, { max: Math.max(1, max - (ext ? ext.length + 1 : 0)), fallback });
    return ext ? `${s}.${ext}` : s;
  }
  // Joins already sanitized segments; refuses anything that could escape the download directory.
  function joinPath(segments) {
    if (!Array.isArray(segments) || !segments.length || segments.length > 8) throw Error('Invalid download path.');
    for (const s of segments) if (typeof s !== 'string' || !s || s === '.' || s === '..' || /[\\/:\u0000-\u001f]/u.test(s) || s !== s.trim() || /^\.|\.$/u.test(s)) throw Error('Invalid download path segment.');
    const path = segments.join('/');
    if ([...path].length > LIMITS.path) throw Error('Download path is too long.');
    return path;
  }
  function validRelativePath(path) {
    try { return typeof path === 'string' && joinPath(path.split('/')) === path; } catch { return false; }
  }
  // Case- and normalization-insensitive identity of a folder or path, as Windows and macOS compare them.
  const pathKey = p => String(p).normalize('NFC').toLowerCase();

  // ---------------------------------------------------------------- naming
  // Words for compact, underscore and hyphen styles: ASCII-folded (accents dropped, other
  // non-ASCII characters removed), apostrophes removed so "Busiek's" stays one word.
  const asciiWords = s => String(s ?? '').normalize('NFKD').replace(/[^\x00-\x7f]/gu, '').replace(/['\u2019]/gu, '').match(/[A-Za-z0-9]+/gu) ?? [];
  const capitalize = w => w.length > 1 ? w[0].toUpperCase() + w.slice(1) : w.toUpperCase();
  // Prefixes the reference backup tool removes from bundle titles (case-insensitive, at the start).
  const PREFIXES = ['Humble Comics Bundle:', 'Humble Comic Bundle:', 'Humble Book Bundle:', 'Humble Tech Book Bundle:', 'Humble Audiobook Bundle:', 'Humble Manga Bundle:', 'Humble Bundle:'];
  function stripPrefix(title) {
    const t = String(title ?? '').trim();
    for (const p of PREFIXES) if (t.toLowerCase().startsWith(p.toLowerCase())) return t.slice(p.length).trim();
    return t;
  }
  // Bundle and title names. compact: "KurtBusieksAstroCityThe30thAnniversaryByImageComics".
  function nameStyle(title, style, { max = LIMITS.segment } = {}) {
    if (style === 'readable') return segment(title, { max });
    const words = asciiWords(title);
    if (!words.length) return segment(title, { max }); // nothing in ASCII: keep the readable title
    const joined = style === 'compact' ? words.map(capitalize).join('') : words.map(capitalize).join(style === 'hyphen' ? '-' : '_');
    return segment(joined, { max });
  }

  // ---------------------------------------------------------------- dates
  // The calendar date written in an ISO timestamp, taken literally: "2026-10-28T23:30:00Z" is
  // 2026-10-28 in every time zone. No conversion, so no one-day shifts. Invalid dates are unknown.
  function calendarDate(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/u.exec(typeof value === 'string' ? value.trim() : '');
    if (!m) return null;
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const days = [31, y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (y < 1970 || mo < 1 || mo > 12 || d < 1 || d > days[mo - 1]) return null;
    return { y: m[1], m: m[2], d: m[3] };
  }
  const DATE_FORMATS = ['YYMMDD', 'YYYYMMDD', 'YYYY-MM-DD', 'none'];
  function formatDate(date, format) {
    if (format === 'none' || !date) return null;
    if (format === 'YYMMDD') return date.y.slice(2) + date.m + date.d;
    if (format === 'YYYYMMDD') return date.y + date.m + date.d;
    return `${date.y}-${date.m}-${date.d}`;
  }
  const ZEROS = { YYMMDD: '000000', YYYYMMDD: '00000000', 'YYYY-MM-DD': '0000-00-00' };

  // ---------------------------------------------------------------- categories
  const TYPE_FOLDERS = { book: 'Books', comic: 'Comics', audiobook: 'Audiobooks', video: 'Video', software: 'Software', game: 'Games', mixed: 'Mixed media' };
  // The reference backup tool's per-bundle rule: mostly audiobooks -> "Audio Books"; comics at least
  // as many as books, or a listed graphic-novel publisher or series -> "Books/Comics"; else "Books/Books".
  const GRAPHIC_NOVEL_BUNDLES = ['hellboy', 'b.p.r.d.', 'witcher', 'elfquest', 'neil gaiman', '2000 ad', 'jinxworld', 'vault comics', 'boom! sci-fi', 'lone wolf', 'dynamic forces', 'vampire hunter d', 'winter horror', 'image comics'];
  function bundleCategory(purchase) {
    const kinds = object(purchase.itemKinds) ? purchase.itemKinds : {};
    const book = kinds.book ?? 0, comic = kinds.comic ?? 0, audio = kinds.audiobook ?? 0, total = book + comic + audio;
    if (!total) return null;
    if (audio > 0 && audio >= total / 2) return ['Audio Books'];
    if (comic >= book) return ['Books', 'Comics'];
    if (GRAPHIC_NOVEL_BUNDLES.some(k => String(purchase.title ?? '').toLowerCase().includes(k))) return ['Books', 'Comics'];
    return ['Books', 'Books'];
  }
  function purchaseKind(purchase, files) {
    const formats = new Map();
    for (const file of files) {
      if (file.supplemental || file.expectedSize === 0) continue;
      if (!formats.has(file.itemId)) formats.set(file.itemId, new Set());
      formats.get(file.itemId).add(file.format);
    }
    const kinds = new Set(), name = String(purchase.title ?? '').toLowerCase();
    const items = purchase.items ?? [...new Map(files.map(f => [f.itemId, {itemId: f.itemId, contentType: f.contentType, admitted: true}])).values()];
    const comics = /\b(?:comics?|manga|graphic novels?)\b/u.test(name) && /\bbundle\b/u.test(name) ||
      GRAPHIC_NOVEL_BUNDLES.some(k => name.includes(k)) && items.some(i => i.admitted && (i.contentType === 'comic' || formats.get(i.itemId)?.has('cbz') || formats.get(i.itemId)?.has('cbr')));
    for (const item of items) {
      if (!item.admitted) continue;
      const available = formats.get(item.itemId) ?? new Set();
      let kind = item.contentType;
      if (kind === 'book' || kind === 'unknown') {
        if (available.has('cbz') || available.has('cbr')) kind = 'comic';
        else if (comics && (kind === 'book' || available.has('pdf')) && !['epub', 'mobi', 'azw3', 'prc'].some(format => available.has(format))) kind = 'comic';
      }
      if (Object.hasOwn(TYPE_FOLDERS, kind)) kinds.add(kind);
    }
    if (!purchase.items && !kinds.size) for (const [kind, count] of Object.entries(purchase.itemKinds ?? {})) if (count && Object.hasOwn(TYPE_FOLDERS, kind)) kinds.add(kind);
    return kinds.size > 1 ? 'mixed' : [...kinds][0] ?? 'unknown';
  }
  function purchaseCategory(purchase, files, scheme) {
    const kind = purchaseKind(purchase, files);
    if (scheme === 'reference' && !Object.keys(purchase.itemKinds ?? {}).some(k => ['game', 'software', 'video'].includes(k))) {
      if (kind === 'comic') return ['Books', 'Comics'];
      const reference = bundleCategory(purchase);
      if (reference) return reference;
    }
    return [TYPE_FOLDERS[kind] ?? 'Other'];
  }
  function categoryOf(file, purchase, scheme) {
    if (scheme === 'reference') { const c = bundleCategory(purchase); if (c) return c; }
    return [TYPE_FOLDERS[file.contentType] ?? 'Other'];
  }

  // ---------------------------------------------------------------- policies
  const LAYOUTS = {
    'type-bundle': 'Content type / Bundle / Files',
    bundle: 'Bundle / Files',
    'year-type-bundle': 'Year / Content type / Bundle / Files',
    'type-bundle-title': 'Content type / Bundle / Title / Files',
    type: 'Content type / Files'
  };
  const NAME_STYLES = ['compact', 'underscore', 'hyphen', 'readable'];
  const DEFAULT_ORGANIZATION = Object.freeze({
    root: 'Humble Library', layout: 'type-bundle', categories: 'type',
    date: 'none', undated: 'omit', bundleName: 'readable', stripPrefix: false, fileName: 'provider'
  });
  const PRESETS = Object.freeze({
    // The organization used before Phase 3 (and the default).
    'hb-default': DEFAULT_ORGANIZATION,
    // The reference backup tool: 261028_KurtBusieksAstroCityThe30thAnniversaryByImageComics under its
    // Audio Books, Books/Comics or Books/Books folders. A purchase without a known date gets no date
    // prefix (that tool's 000000_ folders are still recognized when checking a backup).
    'reference-compatible': Object.freeze({ ...DEFAULT_ORGANIZATION, categories: 'reference', date: 'YYMMDD', undated: 'omit', bundleName: 'compact', stripPrefix: true, bundleMax: 64 }),
    // The same dated compact folders under this extension's content-type folders.
    'compact-dated': Object.freeze({ ...DEFAULT_ORGANIZATION, date: 'YYMMDD', undated: 'omit', bundleName: 'compact', stripPrefix: true })
  });
  function normalizeOrganization(raw = {}) {
    const base = object(raw) && typeof raw.preset === 'string' && PRESETS[raw.preset] ? PRESETS[raw.preset] : DEFAULT_ORGANIZATION;
    const p = { ...base, ...(object(raw) ? raw : {}) };
    const fail = what => { throw Error('Invalid download organization: ' + what + '.'); };
    if (!Object.hasOwn(LAYOUTS, p.layout)) fail('layout');
    if (!['type', 'reference'].includes(p.categories)) fail('category scheme');
    if (!DATE_FORMATS.includes(p.date)) fail('date format');
    if (!['omit', 'zeros'].includes(p.undated)) fail('undated fallback');
    if (!NAME_STYLES.includes(p.bundleName)) fail('bundle name style');
    if (!['provider', 'compact'].includes(p.fileName)) fail('file name style');
    const root = segment(p.root ?? '', { max: 60, fallback: '' });
    if (!root) fail('root folder');
    const bundleMax = Number.isSafeInteger(p.bundleMax) && p.bundleMax >= 16 && p.bundleMax <= LIMITS.segment ? p.bundleMax : LIMITS.segment;
    return Object.freeze({ root, layout: p.layout, categories: p.categories, date: p.date, undated: p.undated, bundleName: p.bundleName, stripPrefix: p.stripPrefix === true, fileName: p.fileName, bundleMax });
  }
  // Settings that decide folder names. File naming is excluded: it never moves a folder.
  const policyKey = p => hash(JSON.stringify([p.root, p.layout, p.categories, p.date, p.undated, p.bundleName, p.stripPrefix, p.bundleMax])).slice(0, 12);

  // The bundle folder name a purchase would get under a policy, before collision handling.
  // purchase: { purchaseId, title, purchasedAt (ISO, may be null), itemKinds }.
  function bundleFolder(purchase, policy) {
    const title = policy.stripPrefix ? stripPrefix(purchase.title) : String(purchase.title ?? '');
    const date = formatDate(calendarDate(purchase.purchasedAt), policy.date) ?? (policy.date !== 'none' && policy.undated === 'zeros' ? ZEROS[policy.date] : null);
    const sep = policy.bundleName === 'readable' ? ' ' : '_';
    const room = policy.bundleMax - (date ? date.length + sep.length : 0);
    const name = nameStyle(title || 'Untitled purchase', policy.bundleName, { max: Math.max(8, room) });
    return date ? `${date}${sep}${name}` : name;
  }
  // A stable suffix that separates distinct purchases whose folder names would otherwise match.
  const withSuffix = (folder, purchaseId, max) => { const tag = '_' + hash(purchaseId).slice(0, 6); return segment(folder, { max: max - tag.length }) + tag; };

  // The folders above the bundle folder for one file.
  // purchase.year, when given, is the year folder recorded with the purchase's folder assignment.
  const yearFolder = purchase => calendarDate(purchase?.purchasedAt)?.y ?? 'Undated';
  function prefixFolders(file, purchase, policy, category) {
    const year = typeof purchase.year === 'string' && /^(?:\d{4}|Undated)$/u.test(purchase.year) ? purchase.year : yearFolder(purchase);
    const cat = category ?? categoryOf(file, purchase, policy.categories);
    switch (policy.layout) {
      case 'bundle': return [];
      case 'year-type-bundle': return [year, ...cat];
      default: return cat;
    }
  }
  // Paths for every file of one purchase, from its assigned bundle folder. Collisions are resolved
  // over all of the purchase's files (not only the ones being downloaded), so a file's path does not
  // depend on which other files were chosen with it. Distinct files that would share a name move
  // into their title's folder; any remaining clash gets a stable suffix from the file's identity.
  function purchasePaths({ files, purchase, policy, folder, category, legacy = false }) {
    const ordered = [...files].sort((a, b) => a.fileKey < b.fileKey ? -1 : a.fileKey > b.fileKey ? 1 : 0);
    const nameOf = f => {
      if (policy.fileName === 'provider') return fileName(f.fileName);
      const { stem, ext } = splitName(f.fileName);
      return fileName(nameStyle(stem, 'compact', { max: LIMITS.file }) + (ext ? '.' + ext : ''));
    };
    const prefix = legacy || policy.layout === 'type' || policy.layout === 'bundle' ? null : category ?? purchaseCategory(purchase, files, policy.categories);
    // Give every file the same purchase directory even if longer filenames need shortening.
    // Leave room for an optional title folder, the filename extension and a collision suffix.
    const parent = legacy || policy.layout === 'type' ? null :
      fit([policy.root, ...prefixFolders(null, purchase, policy, prefix ?? []), folder, 'x'.repeat(64)]).split('/').slice(0, -1);
    const dirOf = f => [...(parent ?? [policy.root, ...prefixFolders(f, purchase, policy, prefix), ...(policy.layout === 'type' ? [] : [folder])]),
      ...(policy.layout === 'type-bundle-title' ? [segment(f.itemTitle)] : [])];
    const keyOf = parts => pathKey(parts.join('/'));
    const counts = new Map();
    for (const f of ordered) { const k = keyOf([...dirOf(f), nameOf(f)]); counts.set(k, (counts.get(k) ?? 0) + 1); }
    const paths = new Map(), used = new Set(), renamed = [];
    for (const f of ordered) {
      let parts = [...dirOf(f), nameOf(f)];
      if (counts.get(keyOf(parts)) > 1 && policy.layout !== 'type-bundle-title' && policy.layout !== 'type') { parts = [...dirOf(f), segment(f.itemTitle), nameOf(f)]; renamed.push(f.fileKey); }
      try {
        const flat = policy.layout === 'type';
        const fitted = flat ? null : fit(parts, '', parent?.length);
        const collision = flat || used.has(pathKey(fitted));
        const target = collision ? fit(parts, ' [' + hash(JSON.stringify([purchase.purchaseId, f.fileKey])).slice(0, 14) + ']', parent?.length) : fitted;
        if (used.has(pathKey(target))) continue;
        used.add(pathKey(target));
        if (collision && !renamed.includes(f.fileKey)) renamed.push(f.fileKey);
        paths.set(f.fileKey, target);
      } catch { /* An unfit file is reported by the planner without invalidating other files. */ }
    }
    return { paths, renamed };
  }
  // Preserve the extension and disambiguators even when the complete path needs shortening.
  function fit(parts, suffix = '', keepPrefix = 0) {
    const out = [...parts];
    const shortFile = (name, max, tail) => {
      const { stem, ext } = splitName(name), extension = ext ? '.' + ext : '';
      const budget = max - [...tail].length - extension.length;
      if (budget < 1) throw Error('Download path is too long.');
      return segment(stem, { max: budget, fallback: 'f' }) + tail + extension;
    };
    const last = out.length - 1;
    if (suffix) out[last] = shortFile(out[last], LIMITS.file, suffix);
    const excess = () => [...out.join('/')].length - LIMITS.path;
    for (let i = last - 1; i >= keepPrefix && excess() > 0; i--) {
      const length = [...out[i]].length, keep = Math.max(i ? 26 : 20, length - excess());
      if (keep < length) out[i] = segment(out[i], { max: keep - 11 }) + '_' + hash(out[i]).slice(0, 10);
    }
    if (excess() > 0) out[last] = shortFile(parts[last], [...out[last]].length - excess(), suffix || ' [' + hash(parts[last]).slice(0, 14) + ']');
    return joinPath(out);
  }

  global.LibraryDownloadPaths = Object.freeze({ yearFolder,
    hash, LIMITS, segment, splitName, fileName, joinPath, validRelativePath, pathKey,
    asciiWords, stripPrefix, nameStyle, calendarDate, formatDate, DATE_FORMATS, ZEROS,
    TYPE_FOLDERS, bundleCategory, categoryOf, purchaseCategory, LAYOUTS, NAME_STYLES, PRESETS, DEFAULT_ORGANIZATION,
    normalizeOrganization, policyKey, bundleFolder, withSuffix, purchasePaths, fit
  });
})(globalThis);
