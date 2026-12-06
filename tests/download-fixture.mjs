// Synthetic helpers for download-management tests. No network, browser or real account data.
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';

export const copy = v => JSON.parse(JSON.stringify(v));
export const ACCOUNT = '11111111-1111-4111-8111-111111111111', OTHER = '22222222-2222-4222-8222-222222222222';
export const settle = async (n = 40) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };

// Loads source files into a fresh context. sources: file -> replacement source text, appended after
// files (negative controls run a deliberately altered copy of a module).
export function load(files, extra = {}, sources = {}) {
  const context = vm.createContext({console, URL, TextEncoder, TextDecoder, FormData, AbortSignal, Date, crypto: webcrypto, setTimeout, clearTimeout, structuredClone, ...extra});
  context.globalThis = context;
  for (const file of files) vm.runInContext(fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8'), context, {filename: file});
  for (const [file, source] of Object.entries(sources)) vm.runInContext(source, context, {filename: file});
  return context;
}

// chrome.storage.local-like area with write accounting.
export function memoryArea(initial = {}) {
  let data = copy(initial), writes = 0, writtenBytes = 0;
  const area = {
    async get(keys) {
      if (keys === null || keys === undefined) return copy(data);
      if (typeof keys === 'string') keys = [keys];
      if (Array.isArray(keys)) return Object.fromEntries(keys.filter(k => k in data).map(k => [k, copy(data[k])]));
      return Object.fromEntries(Object.entries(keys).map(([k, d]) => [k, k in data ? copy(data[k]) : copy(d)]));
    },
    async set(patch) { const text = JSON.stringify(patch); writtenBytes += text.length; writes++; Object.assign(data, JSON.parse(text)); },
    async remove(keys) { for (const k of [].concat(keys)) delete data[k]; },
    get data() { return data; }, get writes() { return writes; }, get writtenBytes() { return writtenBytes; },
    reset() { writes = 0; writtenBytes = 0; }
  };
  return area;
}

// A scripted stand-in for chrome.downloads used by engine unit tests. Installed-browser tests use the real API.
// extensionId: when set, downloads this API starts carry it as byExtensionId, as browsers report.
export function fakeDownloads({ now = () => Date.now(), extensionId } = {}) {
  const items = new Map(), calls = [];
  let next = 1;
  const api = {
    items, calls, reject: null,
    async download(o) {
      calls.push({op: 'download', ...o});
      if (api.reject) throw Error(api.reject);
      const id = next++;
      items.set(id, {id, url: o.url, filename: 'C:\\Users\\tester\\Downloads\\' + o.filename.replaceAll('/', '\\'), state: 'in_progress', paused: false, canResume: false,
        bytesReceived: 0, totalBytes: 100, fileSize: 0, startTime: new Date(now()).toISOString(), exists: true, error: undefined, ...(extensionId ? {byExtensionId: extensionId} : {})});
      return id;
    },
    // A download someone else started: the user, or another extension (byExtensionId).
    foreign(filename, o = {}) {
      const id = next++;
      items.set(id, {id, url: 'https://elsewhere.example/file', filename: 'C:\\Users\\tester\\Downloads\\' + filename.replaceAll('/', '\\'), state: 'in_progress', paused: false, canResume: false,
        bytesReceived: 0, totalBytes: 100, fileSize: 0, startTime: new Date(now()).toISOString(), exists: true, error: undefined, ...o});
      return id;
    },
    async search(q = {}) {
      let list = [...items.values()];
      if (q.id !== undefined) list = list.filter(d => d.id === q.id);
      if (q.startedAfter) list = list.filter(d => d.startTime >= q.startedAfter);
      if (q.filenameRegex) { const r = new RegExp(q.filenameRegex); list = list.filter(d => r.test(d.filename)); }
      return copy(list);
    },
    async pause(id) { calls.push({op: 'pause', id}); const d = items.get(id); if (!d) throw Error('Invalid download id'); d.paused = true; },
    async resume(id) { calls.push({op: 'resume', id}); const d = items.get(id); if (!d || !d.canResume) throw Error('Download must be resumable'); d.paused = false; d.state = 'in_progress'; d.error = undefined; },
    async cancel(id) { calls.push({op: 'cancel', id}); const d = items.get(id); if (d && d.state !== 'complete') { d.state = 'interrupted'; d.error = 'USER_CANCELED'; } },
    finish(id, size = 100) { Object.assign(items.get(id), {state: 'complete', bytesReceived: size, totalBytes: size, fileSize: size}); return {id, state: {previous: 'in_progress', current: 'complete'}}; },
    interrupt(id, error, canResume = false) { Object.assign(items.get(id), {state: 'interrupted', error, canResume}); return {id, state: {previous: 'in_progress', current: 'interrupted'}, error: {current: error}}; }
  };
  return api;
}

export function file(n, o = {}) {
  return {fileKey: `humble:item-${n}:f${n}`, provider: 'humble', accountId: ACCOUNT, purchaseId: 'purchase-1', purchaseTitle: 'Synthetic Book Bundle', itemId: `item-${n}`, itemTitle: `Synthetic Title ${n}`,
    contentType: 'book', format: 'epub', label: 'EPUB', fileName: `synthetic_title_${n}.epub`, expectedSize: 100, checksums: {md5: n.toString(16).padStart(32, '0')}, supplemental: false,
    observedAt: '2026-11-01T00:00:00.000Z', providerRef: {purchaseId: 'purchase-1', itemId: `item-${n}`, link: `synthetic_title_${n}.epub`}, ...o};
}
