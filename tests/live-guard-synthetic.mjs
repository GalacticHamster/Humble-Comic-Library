// Synthetic validation of the independent live-download limits (tests/live-guard/), in installed
// Chrome and Firefox with the development package, a disposable profile and download directory, and
// a local server. Each scenario starts native downloads from the extension's context (as the
// download engine would) and must be stopped by the limits for the expected reason.
//   node tests/live-guard-synthetic.mjs [--firefox] [--out <file.json>]
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {execFileSync} from 'node:child_process';
import {mkdtemp, mkdir, readFile, writeFile, rm} from 'node:fs/promises';
import {join, resolve, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {setTimeout as pause} from 'node:timers/promises';
import {validatePolicy, createGuard} from './live-guard/core.mjs';
import {openSession, enforce, diskSnapshot, LIST} from './live-guard/session.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), firefox = process.argv.includes('--firefox');
const outArg = process.argv.indexOf('--out'), OUT = outArg > 0 ? process.argv[outArg + 1] : null;
const MB = 1024 * 1024;
// Local synthetic responses: /ok (whole file), /slow (2 MB/s, 30 MB), /stall (1 kB then nothing),
// /zip (a server-chosen .zip name), /ping (a provider request).
const server = createServer((req, res) => {
  const u = new URL(req.url, 'http://x'), kind = u.pathname.split('/')[1];
  if (kind === 'ping') { res.writeHead(204); res.end(); return; }
  if (kind === 'ok') { const n = Number(u.searchParams.get('size') ?? 1000); res.writeHead(200, {'Content-Type': 'application/octet-stream', 'Content-Length': n}); res.end(Buffer.alloc(n, 7)); return; }
  if (kind === 'zip') { res.writeHead(200, {'Content-Type': 'application/zip', 'Content-Length': 1000, 'Content-Disposition': 'attachment; filename="book.zip"'}); res.end(Buffer.alloc(1000, 7)); return; }
  const total = kind === 'slow' || kind === 'chunked' ? 30 * MB : kind === 'stall' ? 10 * MB : 50 * MB;
  // chunked: no announced length, so only the bytes received can show the file is too large.
  res.writeHead(200, kind === 'chunked' ? {'Content-Type': 'application/octet-stream'} : {'Content-Type': 'application/octet-stream', 'Content-Length': total});
  if (kind === 'stall') { res.write(Buffer.alloc(1000, 1)); return; }
  let sent = 0; const t = setInterval(() => { if (sent >= total || res.destroyed) { clearInterval(t); res.end(); return; } res.write(Buffer.alloc(100 * 1024, 2)); sent += 100 * 1024; }, 50);
  req.on('close', () => clearInterval(t));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const temporary = await mkdtemp(join(tmpdir(), 'hb-live-guard-')), profile = join(temporary, 'profile'), downloads = join(temporary, 'downloads'), extension = join(temporary, 'extension'), stage = join(temporary, 'package');
// The development package, as the release script builds it (Chrome: downloads required so a
// headless profile can use it; Firefox: optional, granted through the page's own button).
execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts/package-release.ps1'), '-Target', firefox ? 'Firefox' : 'Chrome', '-OutputDirectory', stage], {windowsHide: true, stdio: 'pipe'});
const version = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8')).version;
execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath $env:HB_ZIP -DestinationPath $env:HB_DIR -Force'], {windowsHide: true, env: {...process.env, HB_ZIP: join(stage, `Humble-Comic-Library-${version}${firefox ? '-firefox' : ''}.zip`), HB_DIR: extension}});
if (!firefox) { const m = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8')); m.permissions.push('downloads'); delete m.optional_permissions; await writeFile(join(extension, 'manifest.json'), JSON.stringify(m)); }

const results = [], log = m => console.log('  ' + m);
let session;
try {
  session = await openSession({browser: firefox ? 'firefox' : 'chrome', profile, extension, downloads});
  if (firefox) {
    // The page's own Allow downloads button (prompts are off in this disposable profile).
    const d = session.driver, value = r => r && typeof r === 'object' && 'value' in r ? r.value : r;
    for (let n = 0; n < 100; n++) { if (value(await d.send('WebDriver:ExecuteScript', {script: 'return !document.getElementById("dl-enable").hidden;', args: []})) === true) break; await pause(100); }
    const el = value(await d.send('WebDriver:FindElement', {using: 'css selector', value: '#dl-enable'}));
    await d.send('WebDriver:ElementClick', {id: el['element-6066-11e4-a52e-4f735466cecf']});
    for (let n = 0; n < 100 && !await session.extensionEval('Boolean(chrome.downloads)'); n++) await pause(100);
  }
  assert(await session.extensionEval('Boolean(chrome.downloads)'), 'the downloads permission is available');
  // After a stop removes the optional permission (Firefox), the extension cannot list downloads any
  // more; the test then reads the browser's own list (the person's download is the one saved as
  // user-own.bin).
  const listAll = async () => session.extensionEval(LIST).catch(async () => {
    if (!firefox) return [];
    const d = session.driver; await d.send('Marionette:SetContext', {value: 'chrome'});
    try {
      const r = await d.send('WebDriver:ExecuteScript', {script: `return (async () => { const {Downloads} = ChromeUtils.importESModule('resource://gre/modules/Downloads.sys.mjs');
        return (await (await Downloads.getList(Downloads.ALL)).getAll()).map((x, i) => ({ id: 'p' + i, filename: x.target.path, state: x.succeeded ? 'complete' : x.stopped ? 'interrupted' : 'in_progress', error: x.canceled ? 'USER_CANCELED' : null, owned: !x.target.path.endsWith('user-own.bin') })); })();`, args: [], newSandbox: false});
      return r && typeof r === 'object' && 'value' in r ? r.value : r;
    } finally { await d.send('Marionette:SetContext', {value: 'content'}); }
  });
  const start = (url, filename) => session.extensionEval(`chrome.downloads.download({ url: ${JSON.stringify(url)}, filename: ${JSON.stringify(filename)}, saveAs: false, conflictAction: 'uniquify' }).then(String, e => 'error ' + e.message)`);
  const policyFor = (dir, overrides = {}) => { const v = validatePolicy({maxStarts: 4, maxDistinctFiles: 3, maxTotalBytes: 40 * MB, maxFileBytes: 35 * MB, maxElapsedMs: 120000, maxConcurrent: 2, maxRetriesPerFile: 1, maxRequestsPerMinute: 30, stallMs: 4000,
    destinations: [dir], files: [{name: 'a.epub'}, {name: 'b.pdf'}, {name: 'big.bin', maxBytes: 2 * MB}, {name: 'slow.bin'}, {name: 'book.epub'}], providerHosts: ['127.0.0.1'], ...overrides}); assert(v.ok, JSON.stringify(v.errors)); return v.policy; };
  // A scenario: its own subfolder, its own limits, actions, and the reason it must stop for.
  async function scenario(name, {expect, overrides = {}, act, revoke = false, settle = 1500, stopFile = false, extra = async () => ({})}) {
    const folder = 'case-' + (results.length + 1), dir = join(downloads, folder), guard = createGuard(policyFor(overrides.destinationsUnder ? join(dir, overrides.destinationsUnder) : dir, Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== 'destinationsUnder'))));
    await mkdir(dir, {recursive: true});
    const sf = stopFile ? join(temporary, 'STOP-' + folder) : null, t0 = Date.now();
    let acted = false, stoppedAt = null, quietSince = null;
    const summary = await enforce(session, guard, {destinations: [downloads], revoke, stopFile: sf, log,
      until: async ({stopped, list}) => {
        if (!acted) { acted = true; await act({folder, base, start, stopFile: sf}); return false; }
        if (stopped && stoppedAt === null) stoppedAt = Date.now();
        const busy = (list ?? []).some(d => d.owned && d.state === 'in_progress');
        if (stopped) return Date.now() - stoppedAt > settle && !busy;
        if (!busy) { quietSince ??= Date.now(); return Date.now() - quietSince > settle; } else quietSince = null;
        return Date.now() - t0 > 60000;
      }});
    const after = (await listAll()).filter(d => d.owned && d.filename.replace(/\\/gu, '/').includes('/' + folder + '/'));
    const codes = [...new Set(summary.violations.map(v => v.code))], ok = expect === null ? !summary.stopped : [].concat(expect).some(c => codes.includes(c));
    const r = {name, expect, stopped: summary.stopped, codes, ok, stopMs: stoppedAt ? stoppedAt - t0 : null, starts: summary.starts, totalBytes: summary.totalBytes, revocation: summary.revocation ?? null,
      inProgressAfter: after.filter(d => d.state === 'in_progress').length, ...await extra({summary, dir, after})};
    results.push(r); console.log((ok && r.inProgressAfter === 0 ? 'PASS ' : 'FAIL ') + (firefox ? 'Firefox' : 'Chrome') + ': ' + name + ' :: ' + JSON.stringify({codes, stopMs: r.stopMs, starts: r.starts, bytes: r.totalBytes, revocation: r.revocation, ...Object.fromEntries(Object.entries(r).filter(([k]) => ['overshootBytes', 'unrelated', 'afterStop'].includes(k)))}));
    // Nothing of this scenario keeps running into the next.
    for (const d of await listAll()) if (d.owned && d.state === 'in_progress' && typeof d.id === 'number') await session.extensionEval(`chrome.downloads.cancel(${d.id})`).catch(() => {});
    return r;
  }
  await scenario('an approved file within every limit completes without a stop', {expect: null, act: async ({folder, start}) => { await start(`${base}/ok/a.epub?size=1000&sig=secret`, folder + '/a.epub'); }});
  await scenario('repeated starts of one file (retries beyond the limit)', {expect: 'retries', overrides: {maxStarts: 10}, act: async ({folder, start}) => { for (let i = 0; i < 3; i++) { await start(`${base}/ok/a.epub?size=1000`, folder + `/r${i}/a.epub`); await pause(300); } }});
  await scenario('an unexpected file', {expect: 'unexpected-file', act: async ({folder, start}) => { await start(`${base}/ok/c.epub?size=1000`, folder + '/c.epub'); }});
  await scenario('a duplicate saved under a browser-chosen name ("a (1).epub")', {expect: 'unexpected-file', act: async ({folder, start}) => { await start(`${base}/ok/a.epub?size=1000`, folder + '/a.epub'); await pause(1200); await start(`${base}/ok/a.epub?size=1000`, folder + '/a.epub'); }});
  await scenario('more starts than the budget', {expect: 'starts', overrides: {maxStarts: 2, maxRetriesPerFile: 5, maxConcurrent: 5}, act: async ({folder, start}) => { for (let i = 0; i < 3; i++) { await start(`${base}/ok/b.pdf?size=1000`, folder + `/s${i}/b.pdf`); await pause(200); } }});
  await scenario('a response announcing more than the file may be', {expect: ['file-bytes-announced', 'file-bytes'], act: async ({folder, start}) => { await start(`${base}/slow/big.bin`, folder + '/big.bin'); },
    extra: async ({summary}) => { const x = summary.transfers.find(t => t.name === 'big.bin'); return {overshootBytes: x ? x.bytes - 2 * MB : null}; }});
  await scenario('a response larger than the file may be, without an announced length', {expect: ['file-bytes', 'disk-file-bytes'], act: async ({folder, start}) => { await start(`${base}/chunked/big.bin`, folder + '/big.bin'); },
    extra: async ({summary}) => { const x = summary.transfers.find(t => t.name === 'big.bin'); return {overshootBytes: x ? x.bytes - 2 * MB : null}; }});
  await scenario('a stalled transfer', {expect: 'stalled', overrides: {stallMs: 2500}, act: async ({folder, start}) => { await start(`${base}/stall/slow.bin`, folder + '/slow.bin'); }});
  await scenario('more transfers at once than allowed', {expect: 'concurrent', overrides: {maxConcurrent: 1}, act: async ({folder, start}) => { await start(`${base}/slow/slow.bin`, folder + '/slow.bin'); await start(`${base}/slow/b.pdf`, folder + '/b.pdf'); }});
  await scenario('a download outside the approved destination', {expect: 'destination', overrides: {destinationsUnder: 'Approved'}, act: async ({folder, start}) => { await start(`${base}/ok/a.epub?size=1000`, folder + '/Elsewhere/a.epub'); }});
  // Chrome only: a Firefox event page suspends as part of normal operation, and reloading a temporary
  // add-on ends the automation session, so a background restart is not a Firefox stop signal here.
  if (!firefox) await scenario('the extension background restarted during the run', {expect: 'restart', settle: 3000, act: async ({folder, start}) => { await start(`${base}/slow/slow.bin`, folder + '/slow.bin'); await pause(800); await session.stopBackground(); }});
  await scenario('too many provider requests', {expect: 'request-rate', overrides: {maxRequestsPerMinute: 5}, act: async () => { await session.extensionEval(`Promise.all(Array.from({ length: 8 }, (_, i) => fetch('${base}/ping?i=' + i).catch(() => null))).then(() => true)`); }});
  if (!firefox) await scenario('a server-chosen extension (.zip) on an approved EPUB', {expect: 'unexpected-file', act: async ({folder, start}) => { await start(`${base}/zip/book.epub`, folder + '/book.epub'); }});
  // Emergency stop: a stop file; the person's own download in the same profile is not touched; a
  // start after the stop is cancelled at once; the optional permission is removed where allowed.
  await scenario('emergency stop, with an unrelated download running and a start after the stop', {expect: 'emergency-stop', revoke: true, stopFile: true, settle: 4000,
    act: async ({folder, start, stopFile}) => {
      await start(`${base}/slow/slow.bin`, folder + '/slow.bin'); await pause(800);
      if (firefox) await session.driver.send('Marionette:SetContext', {value: 'chrome'}).then(() => session.driver.send('WebDriver:ExecuteScript', {script: `const [source, target] = arguments; return (async () => { const {Downloads} = ChromeUtils.importESModule('resource://gre/modules/Downloads.sys.mjs'); const d = await Downloads.createDownload({source, target}); (await Downloads.getList(Downloads.ALL)).add(d); d.start(); return true; })();`, args: [`${base}/ok/user.bin?size=3000000`, join(downloads, 'user-own.bin')], newSandbox: false})).finally(() => session.driver.send('Marionette:SetContext', {value: 'content'}));
      else await session.pageDownload(`${base}/slow/user.bin`);
      await pause(800); await writeFile(stopFile, 'stop');
      setTimeout(() => start(`${base}/ok/a.epub?size=1000`, folder + '/after.epub').catch(() => {}), 1500);
    },
    extra: async ({summary}) => {
      const all = await listAll(), user = all.filter(d => !d.owned);
      const after = all.find(d => d.owned && d.filename.endsWith('after.epub'));
      const permission = await session.extensionEval('chrome.permissions.contains({ permissions: ["downloads"] })').catch(() => null);
      return {unrelated: user.map(d => ({state: d.state, error: d.error})), afterStop: after ? after.state + (after.error ? ' ' + after.error : '') : 'not started (permission removed)', permissionAfterStop: permission};
    }});
} finally {
  await session?.close(); server.close(); await pause(800);
  await rm(temporary, {recursive: true, force: true, maxRetries: 5, retryDelay: 200}).catch(() => {});
}
if (OUT) await writeFile(OUT, JSON.stringify({browser: firefox ? 'firefox' : 'chrome', results}, null, 2));
const failed = results.filter(r => !r.ok || r.inProgressAfter !== 0);
assert.equal(failed.length, 0, 'scenarios: ' + JSON.stringify(failed));
console.log(`${results.length} live-guard scenarios passed in ${firefox ? 'Firefox' : 'Chrome'}.`);
