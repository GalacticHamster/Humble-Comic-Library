// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
// Filename-preservation probe for extension-initiated downloads, in installed browsers.
//
//   node tests/downloads-filename-probe.mjs [--firefox] [--out <file.json>]
//
// A minimal test extension (only the "downloads" permission) downloads small, valid synthetic files
// from a local server. Each case serves one file with a chosen Content-Type and Content-Disposition
// while the extension asks for a specific file name. The probe records the name the browser actually
// saved, with and (Chrome) without a downloads.onDeterminingFilename listener limited to this
// extension's own downloads. Disposable profile and download folder; no real provider is involved.
import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import {createServer} from 'node:http';
import {readFile, writeFile, mkdtemp, mkdir, rm, readdir, access} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {deflateRawSync} from 'node:zlib';
import {setTimeout as pause} from 'node:timers/promises';
import {chromePipe, firefoxMarionette, freePort} from './native-protocol.mjs';

const firefox = process.argv.includes('--firefox'), outArg = process.argv.indexOf('--out'), OUT = outArg > 0 ? process.argv[outArg + 1] : null;
const storeFirefox = () => { if (process.platform !== 'win32') return []; try { const l = execFileSync('powershell.exe', ['-NoProfile', '-Command', '(Get-AppxPackage -Name Mozilla.Firefox).InstallLocation'], {windowsHide: true, encoding: 'utf8'}).trim(); return l ? [join(l, 'VFS/ProgramFiles/Firefox Package Root/firefox.exe')] : []; } catch { return []; } };
const candidates = firefox ? [process.env.FIREFOX_BIN, 'C:/Program Files/Mozilla Firefox/firefox.exe', ...storeFirefox()] : [process.env.CHROME_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe'];
let binary; for (const c of candidates.filter(Boolean)) try { await access(c); binary = c; break; } catch {}
if (!binary) throw Error('No browser binary found.');

// ---------------------------------------------------------------- valid small files
const crcTable = Array.from({length: 256}, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = b => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
// A ZIP archive; the first entry may be stored (EPUB requires "mimetype" stored and first).
function zip(entries) {
  const locals = [], centrals = []; let offset = 0;
  for (const {name, data, store} of entries) {
    const raw = Buffer.from(data), body = store ? raw : deflateRawSync(raw), nm = Buffer.from(name), crc = crc32(raw);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(store ? 0 : 8, 8); local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(nm.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(store ? 0 : 8, 10); central.writeUInt32LE(crc, 16); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(nm.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nm, body); centrals.push(central, nm); offset += 30 + nm.length + body.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
const EPUB = zip([{name: 'mimetype', data: 'application/epub+zip', store: true}, {name: 'META-INF/container.xml', data: '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="c.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'}, {name: 'c.opf', data: '<package/>'}]);
const CBZ = zip([{name: 'page-001.png', data: Buffer.from('89504e470d0a1a0a', 'hex'), store: true}]);
const ZIP = zip([{name: 'track-01.mp3', data: Buffer.from('ID3\u0003\u0000\u0000\u0000\u0000\u0000\u0000synthetic', 'latin1'), store: true}]);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');
const CBR = Buffer.concat([Buffer.from('526172211a0700', 'hex'), Buffer.alloc(64, 7)]); // RAR 4 signature
const BIN = Buffer.alloc(256, 3);

// case: [id, served path, body, Content-Type (null: none), Content-Disposition (null: none), requested name]
const CASES = [
  ['epub-as-zip', 'book-a.epub', EPUB, 'application/zip', null, 'book-a.epub'],
  ['epub-as-x-zip-compressed', 'book-b.epub', EPUB, 'application/x-zip-compressed', null, 'book-b.epub'],
  ['epub-as-epub', 'book-c.epub', EPUB, 'application/epub+zip', null, 'book-c.epub'],
  ['epub-as-octet-stream', 'book-d.epub', EPUB, 'application/octet-stream', null, 'book-d.epub'],
  ['epub-no-content-type', 'book-e.epub', EPUB, null, null, 'book-e.epub'],
  ['epub-as-zip-disposition-zip', 'book-f.epub', EPUB, 'application/zip', 'attachment; filename="other-name.zip"', 'book-f.epub'],
  ['epub-as-zip-disposition-epub', 'book-g.epub', EPUB, 'application/zip', 'attachment; filename="book-g.epub"', 'book-g.epub'],
  ['cbz-as-zip', 'comic-a.cbz', CBZ, 'application/zip', null, 'comic-a.cbz'],
  ['cbz-as-cbz', 'comic-b.cbz', CBZ, 'application/vnd.comicbook+zip', null, 'comic-b.cbz'],
  ['cbr-as-rar', 'comic-c.cbr', CBR, 'application/vnd.rar', null, 'comic-c.cbr'],
  ['cbr-as-x-rar', 'comic-d.cbr', CBR, 'application/x-rar-compressed', null, 'comic-d.cbr'],
  ['cbr-as-octet-stream', 'comic-e.cbr', CBR, 'application/octet-stream', null, 'comic-e.cbr'],
  ['zip-as-zip', 'audio-a.zip', ZIP, 'application/zip', null, 'audio-a.zip'],
  ['pdf-as-pdf', 'doc-a.pdf', PDF, 'application/pdf', null, 'doc-a.pdf'],
  ['pdf-as-octet-stream', 'doc-b.pdf', PDF, 'application/octet-stream', null, 'doc-b.pdf'],
  ['mobi-as-octet-stream', 'book-h.mobi', BIN, 'application/octet-stream', null, 'book-h.mobi'],
  ['epub-as-zip-url-zip', 'served-as.zip', EPUB, 'application/zip', null, 'book-i.epub'],
  ['epub-as-zip-disposition-star-zip', 'book-j.epub', EPUB, 'application/zip', "attachment; filename*=UTF-8''book-j.zip", 'book-j.epub'],
  ['epub-disposition-zip-no-type', 'book-k.epub', EPUB, null, 'attachment; filename="book-k.zip"', 'book-k.epub'],
  ['epub-redirect-to-zip-path', 'book-l.epub', EPUB, 'application/zip', null, 'book-l.epub'],
  ['cbz-as-zip-disposition-zip', 'comic-f.cbz', CBZ, 'application/zip', 'attachment; filename="comic-f.zip"', 'comic-f.cbz'],
  ['zip-as-zip-disposition-zip', 'audio-b.zip', ZIP, 'application/zip', 'attachment; filename="audio-b.zip"', 'audio-b.zip']
];
const REDIRECTS = {'book-l.epub': 'book-l-target.zip'};
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x'), name = decodeURIComponent(url.pathname.split('/').at(-1));
  if (REDIRECTS[name]) { res.writeHead(302, {Location: url.pathname.replace(/[^/]+$/u, REDIRECTS[name])}); res.end(); return; }
  const real = Object.entries(REDIRECTS).find(([, to]) => to === name)?.[0] ?? name, c = CASES.find(k => k[1] === real);
  if (!c) { res.writeHead(404); res.end(); return; }
  const headers = {'Content-Length': c[2].length}; if (c[3]) headers['Content-Type'] = c[3]; if (c[4]) headers['Content-Disposition'] = c[4];
  res.writeHead(200, headers); res.end(c[2]);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

// ---------------------------------------------------------------- probe extension
const temporary = await mkdtemp(join(tmpdir(), 'hcl-filename-probe-')), profile = join(temporary, 'profile'), downloads = join(temporary, 'downloads'), extension = join(temporary, 'extension');
await mkdir(profile); await mkdir(downloads); await mkdir(extension);
const manifest = {manifest_version: 3, name: 'Filename probe', version: '1.0', permissions: ['downloads', 'storage'],
  ...(firefox ? {background: {scripts: ['bg.js']}, browser_specific_settings: {gecko: {id: 'filename-probe@invalid'}}} : {background: {service_worker: 'bg.js'}})};
await writeFile(join(extension, 'manifest.json'), JSON.stringify(manifest));
// The listener changes only downloads this extension started and registered an intended name for;
// every other download is left to the browser.
await writeFile(join(extension, 'bg.js'), `
const intended = new Map(); let listening = false;
chrome.runtime.onMessage.addListener((m, sender, respond) => {
  if (m.op === 'listen') { if (chrome.downloads.onDeterminingFilename && !listening) { chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
    if (item.byExtensionId !== chrome.runtime.id || !intended.has(item.url)) return;
    suggest({filename: intended.get(item.url), conflictAction: 'uniquify'}); }); listening = true; } respond({listening: Boolean(chrome.downloads.onDeterminingFilename) }); return; }
  if (m.op === 'intend') { intended.set(m.url, m.filename); respond(true); return; }
});`);
await writeFile(join(extension, 'probe.html'), '<!doctype html><meta charset="utf-8"><script src="probe.js"></script>');
await writeFile(join(extension, 'probe.js'), `
globalThis.runProbe = async (cases, port, mode, folder) => {
  const out = [];
  if (mode === 'determine') { const r = await chrome.runtime.sendMessage({op: 'listen'}); if (!r.listening) return {unsupported: true}; }
  for (const [id, path, , type, disposition, requested] of cases) {
    const url = 'http://127.0.0.1:' + port + '/' + mode + '/' + encodeURIComponent(path), filename = folder + '/' + mode + '/' + requested;
    if (mode === 'determine') await chrome.runtime.sendMessage({op: 'intend', url, filename});
    let downloadId, error = null;
    try { downloadId = await chrome.downloads.download(mode === 'no-filename' ? {url, conflictAction: 'uniquify', saveAs: false} : {url, filename, conflictAction: 'uniquify', saveAs: false}); } catch (e) { error = String(e.message ?? e); }
    let d = null;
    for (let n = 0; downloadId !== undefined && n < 200; n++) { [d] = await chrome.downloads.search({id: downloadId}); if (d && d.state !== 'in_progress') break; await new Promise(r => setTimeout(r, 50)); }
    out.push({id, type, disposition, requested: mode === 'no-filename' ? null : requested, saved: d ? d.filename.split(/[\\\\/]/).at(-1) : null, state: d?.state ?? null, mime: d?.mime ?? null, error: error ?? d?.error ?? null});
  }
  return {results: out};
};`);

let child, driver; const report = {browser: null, platform: process.platform, modes: {}};
try {
  if (firefox) {
    const mport = await freePort();
    await writeFile(join(profile, 'user.js'), [['marionette.port', mport], ['browser.shell.checkDefaultBrowser', false], ['toolkit.telemetry.enabled', false], ['datareporting.healthreport.uploadEnabled', false], ['extensions.update.enabled', false],
      ['browser.download.folderList', 2], ['browser.download.dir', JSON.stringify(downloads)], ['browser.download.useDownloadDir', true], ['browser.download.always_ask_before_handling_new_types', false], ['browser.download.start_downloads_in_tmp_dir', false]].map(([k, v]) => `user_pref("${k}", ${v});`).join('\n') + '\n');
    child = spawn(binary, ['--headless', '--no-remote', '--profile', profile, '--marionette', '--remote-allow-system-access', 'about:blank'], {windowsHide: true, env: {...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1'}, stdio: ['ignore', 'pipe', 'pipe']}); child.on('error', () => {});
    driver = await firefoxMarionette(mport);
    const session = await driver.send('WebDriver:NewSession', {capabilities: {alwaysMatch: {browserName: 'firefox'}}});
    report.browser = 'Firefox ' + ((session.value ?? session).capabilities?.browserVersion ?? '');
    await driver.send('Marionette:SetContext', {value: 'chrome'});
    const location = await driver.send('WebDriver:ExecuteScript', {script: 'return Services.prefs.getIntPref("browser.download.folderList") === 2 && Services.prefs.getBoolPref("browser.download.useDownloadDir") && Services.prefs.getStringPref("browser.download.dir");', args: [], newSandbox: true});
    assert.equal(location.value ?? location, downloads, 'Firefox must use the disposable download directory');
    const installed = await driver.send('Addon:Install', {path: extension, temporary: true}), id = installed.value ?? installed;
    const page = await driver.send('WebDriver:ExecuteScript', {script: 'return WebExtensionPolicy.getByID(arguments[0]).getURL("probe.html");', args: [id], newSandbox: true});
    await driver.send('Marionette:SetContext', {value: 'content'});
    await driver.send('WebDriver:Navigate', {url: page.value ?? page});
    for (const mode of ['requested', 'determine', 'no-filename']) {
      const r = await driver.send('WebDriver:ExecuteAsyncScript', {script: 'const done=arguments[arguments.length-1];runProbe(arguments[0],arguments[1],arguments[2],arguments[3]).then(done,e=>done({error:String(e)}));', args: [CASES.map(c => [c[0], c[1], null, c[3], c[4], c[5]]), port, mode, 'probe'], scriptTimeout: 120000});
      report.modes[mode] = r.value ?? r;
    }
  } else {
    // Extension downloads follow the profile's download directory (not Browser.setDownloadBehavior).
    await mkdir(join(profile, 'Default'), {recursive: true});
    await writeFile(join(profile, 'Default', 'Preferences'), JSON.stringify({download: {default_directory: downloads, prompt_for_download: false, directory_upgrade: true}}));
    child = spawn(binary, ['--headless=new', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${profile}`, '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', 'about:blank'], {stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe']});
    child.stderr.on('data', () => {});
    driver = chromePipe(child);
    const version = await driver.send('Browser.getVersion'); report.browser = version.product;
    const prefs = JSON.parse(await readFile(join(profile, 'Default', 'Preferences'), 'utf8'));
    assert.equal(prefs.download.default_directory, downloads, 'Chrome must use the disposable download directory');
    const {id} = await driver.send('Extensions.loadUnpacked', {path: extension});
    const {targetId} = await driver.send('Target.createTarget', {url: `chrome-extension://${id}/probe.html`});
    const session = (await driver.send('Target.attachToTarget', {targetId, flatten: true})).sessionId;
    for (let n = 0; n < 100; n++) { const r = await driver.send('Runtime.evaluate', {expression: 'typeof runProbe === "function"', returnByValue: true}, session).catch(() => null); if (r?.result?.value) break; await pause(100); }
    for (const mode of ['requested', 'determine', 'no-filename']) {
      const r = await driver.send('Runtime.evaluate', {expression: `runProbe(${JSON.stringify(CASES.map(c => [c[0], c[1], null, c[3], c[4], c[5]]))}, ${port}, ${JSON.stringify(mode)}, 'probe')`, awaitPromise: true, returnByValue: true}, session);
      assert(!r.exceptionDetails, r.exceptionDetails?.exception?.description);
      report.modes[mode] = r.result.value;
    }
  }
  // What landed on disk, per mode folder. Every file must be inside the disposable download folder.
  for (const [mode, result] of Object.entries(report.modes)) {
    if (!result.unsupported) assert.equal(result.results?.length, CASES.length, `Incomplete browser probe for ${mode}`);
    result.onDisk = await readdir(join(downloads, 'probe', mode)).catch(() => []);
  }
  const saved = Object.values(report.modes).flatMap(r => r.results ?? []).filter(x => x.state === 'complete').length;
  assert(saved > 0, 'The filename probe must complete synthetic downloads');
  const inside = (await readdir(downloads, {recursive: true, withFileTypes: true})).filter(e => e.isFile()).length;
  assert.equal(inside, saved, 'every probe download landed in the disposable download folder');
} finally {
  try { if (firefox) await driver?.send('Marionette:Quit', {flags: ['eForceQuit']}); else await driver?.send('Browser.close'); } catch {}
  child?.kill(); server.close(); await pause(500);
  await rm(temporary, {recursive: true, force: true, maxRetries: 10, retryDelay: 200}).catch(() => {});
}
const ext = n => (/\.([^.]+)$/u.exec(n ?? '')?.[1] ?? '').toLowerCase();
console.log(report.browser, report.platform);
for (const [mode, r] of Object.entries(report.modes)) {
  if (r.unsupported) { console.log(`  ${mode}: onDeterminingFilename not available`); continue; }
  for (const x of r.results ?? []) console.log(`  ${mode.padEnd(11)} ${x.id.padEnd(30)} requested .${ext(x.requested ?? x.id).padEnd(5)} saved ${String(x.saved).padEnd(22)} ${x.state} ${x.mime ?? ''}${x.error ? ' error ' + x.error : ''}`);
}
if (OUT) await writeFile(OUT, JSON.stringify(report, null, 2));
