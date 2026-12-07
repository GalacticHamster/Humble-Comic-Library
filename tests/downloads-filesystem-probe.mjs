// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
// Filesystem capability probe for extension pages, in installed browsers.
//
//   node tests/downloads-filesystem-probe.mjs [--firefox] [--out <file.json>]
//
// A minimal test extension ("downloads" and "storage" only) runs in a disposable profile with a
// disposable download folder and a synthetic backup directory. The probe records which directory
// and file APIs exist in the extension page and background, what a directory <input> selection
// exposes (relative paths, sizes, times, streaming, nesting, partial files, a junction pointing
// outside the selection), whether directory handles can be stored and reopened (origin-private
// handles, since an automated test cannot answer a directory picker), and how the browser's own
// download records report file presence after deletion, moving, erasure and a browser restart.
// Nothing outside the disposable directories is read or written.
import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import {createServer} from 'node:http';
import {writeFile, mkdtemp, mkdir, rm, readdir, access, rename, unlink, stat} from 'node:fs/promises';
import {join, dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as pause} from 'node:timers/promises';
import {chromePipe, firefoxMarionette, freePort} from './native-protocol.mjs';

const firefox = process.argv.includes('--firefox'), outArg = process.argv.indexOf('--out'), OUT = outArg > 0 ? process.argv[outArg + 1] : null;
const storeFirefox = () => { if (process.platform !== 'win32') return []; try { const l = execFileSync('powershell.exe', ['-NoProfile', '-Command', '(Get-AppxPackage -Name Mozilla.Firefox).InstallLocation'], {windowsHide: true, encoding: 'utf8'}).trim(); return l ? [join(l, 'VFS/ProgramFiles/Firefox Package Root/firefox.exe')] : []; } catch { return []; } };
const candidates = firefox ? [process.env.FIREFOX_BIN, 'C:/Program Files/Mozilla Firefox/firefox.exe', ...storeFirefox()] : [process.env.CHROME_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe'];
let binary; for (const c of candidates.filter(Boolean)) try { await access(c); binary = c; break; } catch {}
if (!binary) throw Error('No browser binary found.');

// ---------------------------------------------------------------- disposable directories
const temporary = await mkdtemp(join(tmpdir(), 'hcl-fs-probe-')), profile = join(temporary, 'profile'), downloads = join(temporary, 'downloads'), extension = join(temporary, 'extension');
const backup = join(temporary, 'backup'), outside = join(temporary, 'outside');
for (const d of [profile, downloads, extension, backup, outside]) await mkdir(d, {recursive: true});
const files = {
  'Humble Library/Books/Comics/261028_KurtBusieksAstroCityThe30thAnniversaryByImageComics/Astro City Volume 1.pdf': 4096,
  'Humble Library/Books/Comics/261028_KurtBusieksAstroCityThe30thAnniversaryByImageComics/Astro City Volume 2.pdf': 2048,
  'Humble Library/Books/Books/250101_SyntheticShelf/prose.epub': 1500,
  'Humble Library/Books/Books/250101_SyntheticShelf/prose.zip': 1500,
  'Humble Library/Books/Books/250101_SyntheticShelf/unfinished.epub.part': 700,
  'Humble Library/Books/Books/250101_SyntheticShelf/other.pdf.crdownload': 300,
  'Humble Library/Books/Books/250101_SyntheticShelf/empty.epub': 0,
  'Humble Library/Audio Books/240505_SyntheticAudio/part1.zip': 8192,
  ['Humble Library/' + Array.from({length: 12}, (_, i) => 'level' + i).join('/') + '/deep.pdf']: 64
};
for (const [p, size] of Object.entries(files)) { await mkdir(dirname(join(backup, p)), {recursive: true}); await writeFile(join(backup, p), Buffer.alloc(size, p.length % 251)); }
await writeFile(join(outside, 'outside-secret.txt'), 'must never be listed');
// A junction inside the backup that points outside it (Windows; no elevation needed).
let junction = null;
if (process.platform === 'win32') { try { execFileSync('cmd', ['/c', 'mklink', '/J', join(backup, 'Humble Library', 'linked-outside'), outside], {stdio: 'ignore'}); junction = 'Humble Library/linked-outside'; } catch {} }

// ---------------------------------------------------------------- local server for native downloads
const server = createServer((req, res) => { const body = Buffer.alloc(3000, 7); res.writeHead(200, {'Content-Type': 'application/pdf', 'Content-Length': body.length}); res.end(body); });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

// ---------------------------------------------------------------- probe extension
const manifest = {manifest_version: 3, name: 'Filesystem probe', version: '1.0', permissions: ['downloads', 'storage'],
  ...(firefox ? {background: {scripts: ['bg.js']}, browser_specific_settings: {gecko: {id: 'filesystem-probe@invalid'}}} : {background: {service_worker: 'bg.js'}})};
await writeFile(join(extension, 'manifest.json'), JSON.stringify(manifest));
await writeFile(join(extension, 'bg.js'), `
const caps = () => ({ showDirectoryPicker: typeof globalThis.showDirectoryPicker, showOpenFilePicker: typeof globalThis.showOpenFilePicker,
  FileSystemDirectoryHandle: typeof globalThis.FileSystemDirectoryHandle, opfs: typeof navigator.storage?.getDirectory, Worker: typeof globalThis.Worker, document: typeof globalThis.document });
chrome.runtime.onMessage.addListener((m, s, respond) => { if (m.op === 'bg-caps') respond(caps()); });`);
await writeFile(join(extension, 'probe.html'), '<!doctype html><meta charset="utf-8"><input id="dir" type="file" webkitdirectory multiple><input id="one" type="file" multiple><script src="probe.js"></script>');
await writeFile(join(extension, 'worker.js'), `onmessage = async e => { const f = e.data; let n = 0; const r = f.stream().getReader(); for (;;) { const {done, value} = await r.read(); if (done) break; n += value.length; } postMessage({ bytes: n, name: f.name }); };`);
await writeFile(join(extension, 'probe.js'), `
globalThis.capabilities = async () => {
  const input = document.getElementById('dir');
  const out = {
    page: { showDirectoryPicker: typeof globalThis.showDirectoryPicker, showOpenFilePicker: typeof globalThis.showOpenFilePicker, showSaveFilePicker: typeof globalThis.showSaveFilePicker,
      FileSystemDirectoryHandle: typeof globalThis.FileSystemDirectoryHandle, queryPermission: typeof globalThis.FileSystemHandle?.prototype?.queryPermission,
      requestPermission: typeof globalThis.FileSystemHandle?.prototype?.requestPermission, directoryEntries: typeof globalThis.FileSystemDirectoryHandle?.prototype?.entries,
      webkitdirectory: 'webkitdirectory' in input, webkitRelativePath: 'webkitRelativePath' in File.prototype, fileStream: typeof File.prototype.stream,
      opfs: typeof navigator.storage?.getDirectory, Worker: typeof globalThis.Worker, subtleSHA1: null, subtleMD5: null,
      downloadsSearch: typeof chrome.downloads?.search, downloadsShow: typeof chrome.downloads?.show, downloadsShowDefaultFolder: typeof chrome.downloads?.showDefaultFolder, downloadsErase: typeof chrome.downloads?.erase,
      downloadsRemoveFile: typeof chrome.downloads?.removeFile, storagePersist: typeof navigator.storage?.persist },
    background: await chrome.runtime.sendMessage({ op: 'bg-caps' }).catch(e => ({ error: String(e) }))
  };
  try { await crypto.subtle.digest('SHA-1', new Uint8Array(1)); out.page.subtleSHA1 = 'supported'; } catch { out.page.subtleSHA1 = 'unsupported'; }
  try { await crypto.subtle.digest('MD5', new Uint8Array(1)); out.page.subtleMD5 = 'supported'; } catch { out.page.subtleMD5 = 'unsupported'; }
  // Calling the picker without a user gesture shows what the browser requires.
  if (typeof globalThis.showDirectoryPicker === 'function') { try { await showDirectoryPicker(); out.page.pickerWithoutGesture = 'opened'; } catch (e) { out.page.pickerWithoutGesture = e.name; } }
  return out;
};
// A directory <input> selection, as the page sees it.
globalThis.listSelection = async (id) => {
  const files = [...document.getElementById(id).files], t0 = performance.now();
  const rows = files.map(f => ({ path: f.webkitRelativePath || f.name, size: f.size, lastModified: f.lastModified, type: f.type }));
  const enumerateMs = performance.now() - t0;
  // Streaming read of every file, in the page and in a worker.
  let streamed = 0; const s0 = performance.now();
  for (const f of files) { const r = f.stream().getReader(); for (;;) { const { done, value } = await r.read(); if (done) break; streamed += value.length; } }
  const streamMs = performance.now() - s0;
  const worker = new Worker('worker.js'), viaWorker = files.length ? await new Promise(res => { worker.onmessage = e => res(e.data); worker.postMessage(files[0]); }) : null; worker.terminate();
  return { count: files.length, rows, enumerateMs, streamed, streamMs, viaWorker };
};
// Directory handles: origin-private handles stored in IndexedDB and reopened.
globalThis.handles = async (phase) => {
  const open = () => new Promise((res, rej) => { const r = indexedDB.open('probe-handles', 1); r.onupgradeneeded = () => r.result.createObjectStore('h'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const db = await open(), tx = (mode, fn) => new Promise((res, rej) => { const t = db.transaction('h', mode), q = fn(t.objectStore('h')); t.oncomplete = () => res(q?.result); t.onerror = () => rej(t.error); });
  if (phase === 'store') {
    const root = await navigator.storage.getDirectory(), dir = await root.getDirectoryHandle('probe', { create: true }), file = await dir.getFileHandle('a.txt', { create: true });
    const w = await file.createWritable(); await w.write('opfs'); await w.close();
    await tx('readwrite', s => s.put(dir, 'dir'));
    return { stored: true, kind: dir.kind };
  }
  const dir = await tx('readonly', s => s.get('dir'));
  if (!dir) return { reopened: false };
  const names = []; for await (const [name] of dir.entries()) names.push(name);
  return { reopened: true, kind: dir.kind, permission: dir.queryPermission ? await dir.queryPermission({ mode: 'read' }) : 'no-queryPermission', names };
};
// Native download records and file presence.
globalThis.nativeDownload = async (port) => {
  const id = await chrome.downloads.download({ url: 'http://127.0.0.1:' + port + '/file.pdf', filename: 'probe/native.pdf', conflictAction: 'uniquify', saveAs: false });
  for (let i = 0; i < 100; i++) { const [d] = await chrome.downloads.search({ id }); if (d.state === 'complete') return { id, filename: d.filename.split(/[\\\\/]/).slice(-2).join('/'), exists: d.exists }; await new Promise(r => setTimeout(r, 50)); }
  return { id, error: 'not complete' };
};
globalThis.presence = async (id) => { const [d] = await chrome.downloads.search({ id }); return d ? { found: true, exists: d.exists, state: d.state } : { found: false }; };
globalThis.allDownloads = async () => (await chrome.downloads.search({})).map(d => ({ id: d.id, name: d.filename.split(/[\\\\/]/).at(-1), exists: d.exists, state: d.state }));
globalThis.erase = async (id) => (await chrome.downloads.erase({ id })).length;
`);

let child, driver, session; const report = {browser: null, platform: process.platform, junction};
async function evaluate(expression) {
  if (firefox) {
    const r = await driver.send('WebDriver:ExecuteAsyncScript', {script: `const done = arguments[arguments.length - 1]; Promise.resolve(${expression}).then(done, e => done({ error: String(e) }));`, args: [], scriptTimeout: 60000});
    return r && typeof r === 'object' && 'value' in r ? r.value : r;
  }
  const r = await driver.send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true}, session);
  if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
}
let extensionId, firefoxPage;
async function launch() {
  if (firefox) {
    const mport = await freePort();
    await writeFile(join(profile, 'user.js'), [['marionette.port', mport], ['browser.shell.checkDefaultBrowser', false], ['toolkit.telemetry.enabled', false], ['datareporting.healthreport.uploadEnabled', false], ['extensions.update.enabled', false],
      ['browser.download.folderList', 2], ['browser.download.dir', JSON.stringify(downloads)], ['browser.download.useDownloadDir', true], ['browser.download.always_ask_before_handling_new_types', false], ['browser.download.start_downloads_in_tmp_dir', false]].map(([k, v]) => `user_pref("${k}", ${v});`).join('\n') + '\n');
    child = spawn(binary, ['--headless', '--no-remote', '--profile', profile, '--marionette', '--remote-allow-system-access', 'about:blank'], {windowsHide: true, env: {...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1'}, stdio: ['ignore', 'pipe', 'pipe']}); child.on('error', () => {});
    driver = await firefoxMarionette(mport);
    const s = await driver.send('WebDriver:NewSession', {capabilities: {alwaysMatch: {browserName: 'firefox'}}});
    report.browser ??= 'Firefox ' + ((s.value ?? s).capabilities?.browserVersion ?? '');
    // Temporary add-ons do not survive a restart; the same ID is installed again. The browser's
    // download history belongs to the profile and is unaffected.
    const installed = await driver.send('Addon:Install', {path: extension, temporary: true}); extensionId = installed && typeof installed === 'object' && 'value' in installed ? installed.value : installed;
    await driver.send('Marionette:SetContext', {value: 'chrome'});
    const page = await driver.send('WebDriver:ExecuteScript', {script: 'return WebExtensionPolicy.getByID(arguments[0])?.getURL("probe.html") ?? null;', args: [extensionId], newSandbox: true});
    await driver.send('Marionette:SetContext', {value: 'content'});
    firefoxPage = page && typeof page === 'object' && 'value' in page ? page.value : page;
    if (!firefoxPage) return false;
    await driver.send('WebDriver:Navigate', {url: firefoxPage});
  } else {
    await mkdir(join(profile, 'Default'), {recursive: true});
    await writeFile(join(profile, 'Default', 'Preferences'), JSON.stringify({download: {default_directory: downloads, prompt_for_download: false, directory_upgrade: true}, extensions: {ui: {developer_mode: true}}}));
    child = spawn(binary, ['--headless=new', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${profile}`, '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', 'about:blank'], {stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe']});
    child.stderr.on('data', () => {});
    driver = chromePipe(child);
    report.browser ??= (await driver.send('Browser.getVersion')).product;
    ({id: extensionId} = await driver.send('Extensions.loadUnpacked', {path: extension}));
    const {targetId} = await driver.send('Target.createTarget', {url: `chrome-extension://${extensionId}/probe.html`});
    session = (await driver.send('Target.attachToTarget', {targetId, flatten: true})).sessionId;
    await driver.send('DOM.enable', {}, session);
  }
  for (let i = 0; i < 100; i++) { if (await evaluate('typeof capabilities === "function"').catch(() => false)) return true; await pause(100); }
  return false;
}
async function close() {
  try { if (firefox) await driver.send('Marionette:Quit', {flags: ['eForceQuit']}); else await driver.send('Browser.close'); } catch {}
  child?.kill(); await pause(1500);
}
// Sets a directory <input>'s selection the way the automation protocol allows.
async function selectDirectory(id, path) {
  try {
    if (firefox) {
      const el = await driver.send('WebDriver:FindElement', {using: 'css selector', value: '#' + id});
      await driver.send('WebDriver:ElementSendKeys', {id: (el.value ?? el)['element-6066-11e4-a52e-4f735466cecf'], text: path});
    } else {
      const {root} = await driver.send('DOM.getDocument', {}, session), {nodeId} = await driver.send('DOM.querySelector', {nodeId: root.nodeId, selector: '#' + id}, session);
      await driver.send('DOM.setFileInputFiles', {nodeId, files: [path]}, session);
    }
    return {set: true};
  } catch (e) { return {set: false, error: String(e.message ?? e).slice(0, 200)}; }
}

try {
  assert(await launch(), 'probe page loaded');
  report.capabilities = await evaluate('capabilities()');
  // Directory input: the whole backup, then one bundle directory.
  report.directoryInput = {};
  for (const [label, path] of [['backup-root', backup], ['bundle-directory', join(backup, 'Humble Library/Books/Books/250101_SyntheticShelf')]]) {
    const set = await selectDirectory('dir', path), listed = set.set ? await evaluate('listSelection("dir")') : null;
    report.directoryInput[label] = {...set, listed, outsideListed: Boolean(listed?.rows?.some(r => r.path.includes('outside-secret')))};
    await evaluate('(document.getElementById("dir").value = "", true)').catch(() => {});
  }
  // Individual file selection.
  const one = join(backup, 'Humble Library/Books/Books/250101_SyntheticShelf/prose.epub');
  const oneSet = await selectDirectory('one', one);
  report.fileInput = {...oneSet, listed: oneSet.set ? await evaluate('listSelection("one")') : null};
  // Origin-private directory handles stored in IndexedDB.
  report.handles = {store: await evaluate('handles("store")'), afterReload: null, afterRestart: null};
  if (firefox) await driver.send('WebDriver:Navigate', {url: firefoxPage}); else await driver.send('Page.reload', {}, session);
  for (let i = 0; i < 50 && !await evaluate('typeof handles === "function"').catch(() => false); i++) await pause(100);
  report.handles.afterReload = await evaluate('handles("reopen")');
  // Native download records: completion, then the file deleted, moved and the record erased.
  const native = await evaluate(`nativeDownload(${port})`), file = join(downloads, 'probe', 'native.pdf');
  report.native = {download: native, steps: []};
  const step = async (label, action) => { await action?.(); const t0 = Date.now(); const samples = []; for (const wait of [0, 500, 2000, 5000]) { await pause(Math.max(0, wait - (Date.now() - t0))); samples.push({afterMs: wait, ...(await evaluate(`presence(${native.id})`))}); } report.native.steps.push({label, samples}); };
  await step('completed');
  await step('file deleted outside the browser', () => unlink(file));
  await writeFile(file, Buffer.alloc(3000, 7));
  await step('file restored at the same path');
  await step('file moved elsewhere', () => rename(file, file + '.moved'));
  await rename(file + '.moved', file);
  // Browser restart: does the record (and its ID) survive?
  report.native.beforeRestart = await evaluate('allDownloads()');
  await close();
  assert(await launch(), 'probe page loaded after restart');
  report.native.afterRestart = await evaluate('allDownloads()');
  report.handles.afterRestart = await evaluate('handles("reopen")');
  report.native.erased = await evaluate(`erase(${report.native.afterRestart[0]?.id ?? native.id})`);
  report.native.afterErase = await evaluate('allDownloads()');
  report.native.fileAfterErase = await stat(file).then(() => 'still on disk', () => 'gone');
  // Every download stayed in the disposable folder.
  report.disposableDownloads = (await readdir(downloads, {recursive: true})).length;
} finally {
  await close(); server.close();
  await rm(temporary, {recursive: true, force: true, maxRetries: 10, retryDelay: 200}).catch(() => {});
}
console.log(JSON.stringify(report, null, 2));
if (OUT) { await mkdir(dirname(OUT), {recursive: true}); await writeFile(OUT, JSON.stringify(report, null, 2)); }
