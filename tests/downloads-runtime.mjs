// Installed-extension download validation in disposable Chrome or Firefox profiles.
//   node tests/downloads-runtime.mjs [--firefox]
//   node tests/downloads-runtime.mjs --workflows [--firefox]  (unpacked UI validation)
// Uses a development test package: the signed-link host list admits this run's local server and an
// extension test page stands in for the Humble tab. Files go to a temporary download directory.
// No real accounts, Humble requests or personal libraries are involved.
import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import {createServer} from 'node:http';
import {copyFile, readFile, writeFile, mkdtemp, mkdir, rm, readdir, stat, access} from 'node:fs/promises';
import {join, resolve, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {setTimeout as pause} from 'node:timers/promises';
import {chromePipe, firefoxMarionette, freePort} from './native-protocol.mjs';
import {spotlight} from './download-purchase-fixture.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), firefox = process.argv.includes('--firefox'), humble = process.argv.includes('--humble');
const manager = process.argv.includes('--manager'), evidence = process.argv.includes('--evidence');
const planOnly = process.argv.includes('--plan-only');
const ordinary = process.argv.includes('--ordinary');
const backupAcceptance = process.argv.includes('--backup-acceptance');
const purchaseActivity = process.argv.includes('--purchase-activity');
const workflows = ordinary || backupAcceptance || purchaseActivity || process.argv.includes('--workflows');
const phase6g = process.argv.includes('--phase6g');
// --backup: the Backup view against a synthetic existing backup in a disposable folder.
const backup = process.argv.includes('--backup'), scale = process.argv.includes('--scale');
// --humble (Chrome): the real content script on an intercepted https://www.humblebundle.com page signs the files.
if (humble && firefox) throw Error('--humble uses Chrome request interception and runs in Chrome only.');
const storeFirefox = () => { if (process.platform !== 'win32') return []; try { const l = execFileSync('powershell.exe', ['-NoProfile', '-Command', '(Get-AppxPackage -Name Mozilla.Firefox).InstallLocation'], {windowsHide: true, encoding: 'utf8'}).trim(); return l ? [join(l, 'VFS/ProgramFiles/Firefox Package Root/firefox.exe')] : []; } catch { return []; } };
const candidates = firefox ? [process.env.FIREFOX_BIN, 'C:/Program Files/Mozilla Firefox/firefox.exe', ...storeFirefox()] : [process.env.CHROME_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium'];
let binary; for (const c of candidates.filter(Boolean)) try { await access(c); binary = c; break; } catch {}
if (!binary) throw Error(`Set ${firefox ? 'FIREFOX_BIN' : 'CHROME_BIN'} to run installed download checks.`);

const SLOW = 320 * 1024, requests = [];
let refuseSigning = false;
// Synthetic file contents that differ for every name (distinct volumes never share a checksum).
const body = (name, size) => { const seed = [...name].reduce((a, c) => a + c.charCodeAt(0), 0), b = Buffer.alloc(size); for (let i = 0; i < size; i++) b[i] = (i * 31 + seed) & 255; return b; };
const SIZES = {'prose.epub': 1000, 'prose.pdf': 2000, 'comic vol 1.cbz': 3000, 'comic vol 2.cbz': 3000, 'expiring.epub': 1000, 'slow.epub': SLOW, 'cancel.epub': SLOW, 'restart.epub': SLOW};
if (workflows) SIZES['mismatch.epub'] = 400;
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1'), name = decodeURIComponent(url.pathname.replace(/^\/files\//u, ''));
  if (ordinary && (url.pathname.startsWith('/home/library') || url.pathname.startsWith('/_next/static/chunks/'))) {
    let postData = '';
    for await (const chunk of req) postData += chunk;
    const reply = await serveHumble({request: {url: url.href, headers: req.headers, method: req.method, postData}});
    res.writeHead(reply.responseCode, Object.fromEntries(reply.responseHeaders.map(h => [h.name, h.value])));
    res.end(Buffer.from(reply.body, 'base64'));
    return;
  }
  if (url.pathname.startsWith('/files/')) requests.push({name, token: url.searchParams.get('token'), range: req.headers.range ?? null});
  if (name === 'expired') { res.writeHead(403, {'Content-Type': 'text/plain'}); res.end('expired'); return; }
  const size = SIZES[name]; if (!size) { res.writeHead(404); res.end(); return; }
  let data = body(name, size), status = 200; const headers = {'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes'};
  const range = /^bytes=(\d+)-$/u.exec(req.headers.range ?? '');
  if (range) { const start = Number(range[1]); data = data.subarray(start); status = 206; headers['Content-Range'] = `bytes ${start}-${size - 1}/${size}`; }
  headers['Content-Length'] = data.length; res.writeHead(status, headers);
  if (size < SLOW) { res.end(data); return; }
  // Slow files stream in small chunks so pause, cancel and restart happen mid-transfer.
  const delay = name === 'restart.epub' ? 600 : 150;
  for (let i = 0; i < data.length && !res.destroyed; i += 16384) { res.write(data.subarray(i, i + 16384)); await pause(delay); }
  res.end();
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

// Synthetic Humble responses for --humble: purchase page (with its flight bootstrap), the script chunk
// naming the signing action, and the signing response. The action identifier is generated per run.
const HUMBLE_ACTION = [...Array(40)].map(() => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join(''), humbleRequests = [];
const HUMBLE_ITEMS = [['item-1', 'Synthetic Prose', [['EPUB', 'prose.epub', 1000], ['PDF', 'prose.pdf', 2000]]], ['item-2', 'Synthetic Comic', [['CBZ', 'comic vol 1.cbz', 3000], ['CBZ', 'comic vol 2.cbz', 3000]]]];
const encodeLink = l => l.split('/').map(x => encodeURIComponent(x).replace(/[!'()*]/gu, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())).join('/');
function humblePage() {
  const modules = ['1:I' + JSON.stringify(['1', ['static/chunks/app-shell.js', 'static/chunks/product-downloads.js'], 'ProductKeysDownloads']), '2:I' + JSON.stringify(['2', [], 'AuthProvider'])];
  const downloads = HUMBLE_ITEMS.map(([id, title, files]) => ({id, title, type: 'download_drm_free', giftStatus: 'unassigned', downloads: [{platform: 'ebook', downloadStruct: files.map(([name, web, size]) => ({name, url: {web}, fileSize: size}))}]}));
  const models = [['$', '$L2', null, {user: {id: 'principal-A'}}], ['$', '$L1', null, {productEntitlementId: 'purchase-1', userLibraryItem: {id: 'detail', title: 'Humble Book Bundle: Synthetic Shelf', userId: 'hub-A', entitlements: {downloads, keys: []}}}]];
  const frames = modules.join('\n') + '\n0:' + JSON.stringify(models) + '\n';
  return '<!doctype html><html><head><title>Library</title></head><body><main>Synthetic Library purchase</main><script>self.__next_f.push(' + JSON.stringify([1, frames]) + ')</script></body></html>';
}
async function serveHumble({request}) {
  const url = new URL(request.url), headers = Object.fromEntries(Object.entries(request.headers).map(([k, v]) => [k.toLowerCase(), v]));
  humbleRequests.push({method: request.method, path: url.pathname, action: headers['next-action'] ?? null, body: request.postData ?? null});
  const reply = (body, type, code = 200) => ({responseCode: code, responseHeaders: [{name: 'Content-Type', value: type}], body: Buffer.from(body).toString('base64')});
  if (url.pathname === '/_next/static/chunks/product-downloads.js') return reply('self.a=1;(0,r.createServerReference)("' + 'e'.repeat(40) + '",r.callServer,void 0,r.findSourceMapURL,"revealKey");(0,r.createServerReference)("' + HUMBLE_ACTION + '",r.callServer,void 0,r.findSourceMapURL,"getSignedUrlsForEntitlements")', 'text/javascript');
  if (url.pathname === '/_next/static/chunks/app-shell.js') {
    if (ordinary) await pause(3500); // Leave enough time for the normal Activity status poll.
    return reply('self.b=2;', 'text/javascript');
  }
  if (['/home/library', '/home/library/purchase-1'].includes(url.pathname) && request.method === 'GET') return reply(humblePage(), 'text/html; charset=utf-8');
  if (url.pathname === '/home/library/purchase-1' && request.method === 'POST') {
    if (refuseSigning || headers['next-action'] !== HUMBLE_ACTION) return reply('Server action not found.', 'text/plain', refuseSigning ? 409 : 404);
    const [[id]] = JSON.parse(request.postData), item = HUMBLE_ITEMS.find(i => i[0] === id);
    const map = {['synthetic_' + id]: {ebook: Object.fromEntries(item[2].map(([, web]) => [encodeLink(web), 'http://127.0.0.1:' + port + '/files/' + encodeURIComponent(web) + '?token=SYNTHETIC_SECRET']))}};
    return reply('0:{"a":"$@1","f":"","b":"synthetic"}\n1:' + JSON.stringify({ok: true, data: {signedUrls: map}}) + '\n', 'text/x-component');
  }
  return reply('', 'text/plain', 404);
}
const temporary = await mkdtemp(join(tmpdir(), 'hcl-downloads-test-')), profile = join(temporary, 'profile'), stage = join(temporary, 'package'), downloads = join(temporary, 'downloads'), extension = join(temporary, 'extension');
await mkdir(profile); await mkdir(stage); await mkdir(downloads); await mkdir(extension);
let child, driver;
const checksSource = await readFile(join(root, 'tests/downloads-runtime-checks.js'), 'utf8');
const scaleArg = process.argv.indexOf('--scale-files'), config = {port, slowSize: SLOW, firefox, workflows, phase6g, scaleFiles: scaleArg > 0 ? Number(process.argv[scaleArg + 1]) : 16500};
if (purchaseActivity) config.spotlight = spotlight;
// A synthetic backup in the reference backup tool's layout, inside this run's disposable folder.
const backupDir = join(temporary, 'HumbleBundles_New');
if (backupAcceptance) {
  const {createHash} = await import('node:crypto');
  config.md5 = {'prose.epub': createHash('md5').update(body('prose.epub', 1000)).digest('hex')};
}
if (backup) {
  const {createHash} = await import('node:crypto');
  config.md5 = Object.fromEntries(Object.entries(SIZES).map(([name, size]) => [name, createHash('md5').update(body(name, size)).digest('hex')]));
  const shelf = 'Books/Comics/000000_SyntheticShelf';
  const layout = [[shelf + '/prose.epub', 'prose.epub', 1000], [shelf + '/comic vol 1.cbz', 'comic vol 1.cbz', 3000], [shelf + '/comic vol 2.cbz.part', null, 100],
    ['Loose copies/prose.pdf', 'prose.pdf', 2000], ['_sync_state/download_log.jsonl', null, 40], ['notes.txt', null, 12]];
  for (const [path, source, size] of layout) { await mkdir(dirname(join(backupDir, path)), {recursive: true}); await writeFile(join(backupDir, path), source ? body(source, size) : Buffer.alloc(size, 1)); }
  config.listing = layout.map(([path, source, size]) => ({path: 'HumbleBundles_New/' + path, source, size}));
  if (!firefox) { await mkdir(join(backupDir, 'big'), {recursive: true}); const fd = await (await import('node:fs/promises')).open(join(backupDir, 'big', 'large.bin'), 'w'); const chunk = Buffer.alloc(4 * 1024 * 1024, 7); for (let i = 0; i < 64; i++) await fd.write(chunk); await fd.close(); }
}
const phase5 = join(root, 'audit-artifacts/download-management/phase5');
if (planOnly) config.legacy = JSON.parse(await readFile(join(root, 'tests/fixtures/download-storage-legacy.json'), 'utf8'));
// Exchanges history files between a Chrome run and a Firefox run through the ignored evidence folder.
let phaseRunnerRef;
async function crossBrowser(self, other) {
  const text = await readFile(join(phase5, 'history-export-' + other + '.json'), 'utf8').catch(() => null);
  if (text) { config.crossManifest = JSON.parse(text); for (const c of (await phaseRunnerRef('backup-cross')).checks) console.log('PASS installed ' + (firefox ? 'Firefox' : 'Chrome') + ': ' + c); }
  else console.log('NOTE no history from a ' + other + ' run yet; run the ' + other + ' backup checks to exchange history files');
  const mine = (await phaseRunnerRef('backup-export')).manifest;
  await mkdir(phase5, {recursive: true}); await writeFile(join(phase5, 'history-export-' + self + '.json'), JSON.stringify(mine));
}
async function backupEvidence(name, data) { if (!evidence) return; await mkdir(phase5, {recursive: true}); await writeFile(join(phase5, name), typeof data === 'string' ? data : Buffer.isBuffer(data) ? data : JSON.stringify(data, null, 2)); }
const replaceOnce = async (file, from, to) => { const p = join(extension, file), s = await readFile(p, 'utf8'); assert.equal(s.split(from).length, 2, `${file} test rewrite must apply exactly once`); await writeFile(p, s.replace(from, to)); };
try {
  if (workflows) {
    // Install an unpacked disposable copy without creating a release archive.
    const script = await readFile(join(root, 'scripts/package-release.ps1'), 'utf8');
    const list = script.match(/\$releaseFiles = @\(([\s\S]+?)\n\)/u)[1];
    for (const [, file] of list.matchAll(/'([^']+)'/gu)) {
      await mkdir(dirname(join(extension, file)), {recursive: true});
      await copyFile(join(root, file), join(extension, file));
    }
    if (firefox) {
      const base = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
      const overlay = JSON.parse(await readFile(join(root, 'manifests/firefox.json'), 'utf8'));
      await writeFile(join(extension, 'manifest.json'), JSON.stringify({...base, ...overlay}));
    }
  } else {
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts/package-release.ps1'), '-Target', firefox ? 'Firefox' : 'Chrome', '-OutputDirectory', stage], {windowsHide: true, stdio: 'pipe'});
    const version = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8')).version;
    execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath $env:HCL_ZIP -DestinationPath $env:HCL_DIR -Force'], {windowsHide: true, env: {...process.env, HCL_ZIP: join(stage, `Humble-Comic-Library-${version}${firefox ? '-firefox' : ''}.zip`), HCL_DIR: extension}});
  }
  await replaceOnce('download-humble.js', 'const TEST_ORIGINS = Object.freeze([]);', `const TEST_ORIGINS = Object.freeze(['http://127.0.0.1:${port}']);`);
  if (!humble && !ordinary) await replaceOnce('download-background.js', 'const TEST_PROVIDER = false;', 'const TEST_PROVIDER = true;');
  if (ordinary) {
    const m = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
    m.host_permissions = ['http://127.0.0.1/*'];
    m.permissions.push('tabs');
    m.content_scripts = [{ matches: ['http://127.0.0.1/*'], js: ['library-entitlements.js', 'download-paths.js', 'download-core.js', 'download-humble.js', 'ordinary-bridge.js'] }];
    await writeFile(join(extension, 'manifest.json'), JSON.stringify(m));
    await writeFile(join(extension, 'ordinary-bridge.js'), 'HumbleDownloads.installBridge();document.documentElement.dataset.hclOrdinaryBridge = "loaded";');
    await replaceOnce('download-background.js', "new URL(sender.url).origin === 'https://www.humblebundle.com'", "new URL(sender.url).origin === 'http://127.0.0.1:" + port + "'");
    await replaceOnce('downloads.js', "url: 'https://www.humblebundle.com/home/library'", `url: 'http://127.0.0.1:${port}/home/library'`);
    await replaceOnce('downloads.html', '<script src="downloads.js">', '<script src="ordinary-observer.js"></script><script src="downloads.js">');
    await writeFile(join(extension, 'ordinary-observer.js'), 'addEventListener("error", e => document.documentElement.dataset.hclOrdinaryError = e.message);');
  }
  if (phase6g) {
    // Keep the disposable observer page alive across the reset so it can inspect the installed
    // worker's deletion result and both databases. The worker and production reset are unchanged.
    await replaceOnce('downloads.js', "if (namespace === 'local' && changes.hclDownloadDataClearedAt) { if (!deleting) location.reload(); return; }",
      "if (namespace === 'local' && changes.hclDownloadDataClearedAt) return;");
  }
  if (!firefox) {
    // Chrome cannot accept an optional-permission prompt headlessly; the test package requests it at install.
    const m = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
    assert.deepEqual(m.optional_permissions, ['downloads']); m.permissions.push('downloads'); delete m.optional_permissions;
    await writeFile(join(extension, 'manifest.json'), JSON.stringify(m));
  }
  const log = check => console.log(`PASS installed ${firefox ? 'Firefox' : 'Chrome'}: ${check}`);
  let phaseRunner, reload, enable;
  async function ordinaryChecks(openProvider, selectManager) {
    await phaseRunner('ordinary-bootstrap');
    await openProvider();
    await selectManager();
    for (const c of (await phaseRunner('ordinary-start')).checks) log(c);
    await selectManager();
    refuseSigning = true;
    for (const c of (await phaseRunner('ordinary-blocked')).checks) log(c);
    assert.deepEqual(requests.map(r => r.name), ['prose.epub']);
    assert.equal(humbleRequests.filter(r => r.method === 'POST').length, 2, 'a remembered signing conflict was not repeated with the same ID');
  }
  async function workflowChecks(openOptions, findLaunch) {
    for (const c of (await phaseRunner('workflow-ui')).checks) log(c);
    const options = await openOptions();
    for (const [view, selection] of [['titles', 'title'], ['groups', 'purchase']]) {
      for (const c of (await phaseRunner('workflow-options-' + view, options)).checks) log(c);
      const opened = await findLaunch(selection);
      for (const c of (await phaseRunner('workflow-launched-' + selection, opened)).checks) log(c);
    }
    assert.deepEqual(requests.map(r => r.name).sort(), ['comic vol 1.cbz', 'comic vol 2.cbz', 'mismatch.epub', 'prose.epub', 'prose.pdf']);
    log('download server received exactly the five reviewed files, including the mismatch probe');
  }
  async function workflowEvidence(capture) {
    if (!evidence) return;
    const out = join(root, 'audit-artifacts/download-management', phase6g ? 'valiant-repeat' : 'phase7-usability');
    await mkdir(out, {recursive: true});
    for (const phase of ['workflow-library-preview', 'workflow-backup', 'manager-scale']) {
      for (const c of (await phaseRunner(phase)).checks) log(c);
      await writeFile(join(out, (firefox ? 'firefox-' : 'chrome-') + phase + '.png'), Buffer.from(await capture(), 'base64'));
    }
    for (const c of (await phaseRunner('manager-zoom')).checks) log(c);
    if (phase6g) for (const c of (await phaseRunner('workflow-clear-data')).checks) log(c);
  }
  const isLaunch = (url, selection) => {
    const parsed = new URL(url);
    return parsed.pathname === '/downloads.html' && parsed.searchParams.get('purchase') === 'purchase-1' &&
      parsed.searchParams.get('title') === (selection === 'title' ? 'item-1' : null);
  };
  async function managerChecks(capture, reopen, narrowKeyboard) {
    for (const view of ['library', 'preferences', 'metadata', 'activity', 'completed', 'scale']) {
      if (view === 'scale') await reopen();
      for (const c of (await phaseRunner('manager-' + view)).checks) log(c);
      if (evidence && !['metadata', 'scale'].includes(view)) {
        const out = join(root, 'audit-artifacts/download-management/phase4');
        await mkdir(out, {recursive: true});
        await writeFile(join(out, `manager-${firefox ? 'firefox' : 'chrome'}-${view}.png`), Buffer.from(await capture(), 'base64'));
      }
    }
    const zoomed = await phaseRunner('manager-zoom'); for (const c of zoomed.checks) log(c); console.log('ZOOM ' + JSON.stringify(zoomed.metrics.filter(m => m.view === 'library' || m.zoom === 2)));
    await narrowKeyboard();
    for (const c of (await phaseRunner('manager-narrow')).checks) log(c);
  }
  if (firefox) {
    const mport = await freePort();
    await writeFile(join(profile, 'user.js'), [['marionette.port', mport], ['browser.shell.checkDefaultBrowser', false], ['browser.startup.homepage', '"about:blank"'], ['toolkit.telemetry.enabled', false], ['datareporting.healthreport.uploadEnabled', false],
      ['extensions.update.enabled', false], ['network.captive-portal-service.enabled', false], ['browser.download.folderList', 2], ['browser.download.dir', JSON.stringify(downloads)], ['browser.download.useDownloadDir', true],
      ['browser.download.always_ask_before_handling_new_types', false], ['browser.download.start_downloads_in_tmp_dir', false], ['extensions.webextOptionalPermissionPrompts', false]].map(([k, v]) => `user_pref("${k}", ${v});`).join('\n') + '\n');
    child = spawn(binary, ['--headless', '--no-remote', '--profile', profile, '--marionette', '--remote-allow-system-access', 'about:blank'], {windowsHide: true, env: {...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1'}, stdio: ['ignore', 'pipe', 'pipe']}); child.on('error', () => {});
    driver = await firefoxMarionette(mport);
    await driver.send('WebDriver:NewSession', {capabilities: {alwaysMatch: {browserName: 'firefox'}}});
    await driver.send('Marionette:SetContext', {value: 'chrome'});
    const location = await driver.send('WebDriver:ExecuteScript', {script: 'return Services.prefs.getIntPref("browser.download.folderList") === 2 && Services.prefs.getBoolPref("browser.download.useDownloadDir") && Services.prefs.getStringPref("browser.download.dir");', args: [], newSandbox: true});
    assert.equal(location.value ?? location, downloads, 'Firefox must use the disposable download directory');
    const installed = await driver.send('Addon:Install', {path: extension, temporary: true}), id = installed.value ?? installed;
    const page = await driver.send('WebDriver:ExecuteScript', {script: 'return WebExtensionPolicy.getByID(arguments[0]).getURL("downloads.html");', args: [id], newSandbox: true});
    await driver.send('Marionette:SetContext', {value: 'content'});
    const open = async () => { await driver.send('WebDriver:Navigate', {url: page.value ?? page}); for (let n = 0; n < 100; n++) { const r = await driver.send('WebDriver:ExecuteScript', {script: 'return document.readyState==="complete"&&!!globalThis.LibraryDownloads;', args: []}); if ((r.value ?? r) === true) break; await pause(50); } };
    phaseRunnerRef = phaseRunner = async (phase, tab) => {
      if (tab) await driver.send('WebDriver:SwitchToWindow', {handle: tab});
      await driver.send('WebDriver:ExecuteScript', {script: checksSource + `; const root=document.documentElement;delete root.dataset.hclChecks; installedDownloadChecks(${JSON.stringify(phase)},${JSON.stringify(config)}).then(r=>{root.dataset.hclChecks=JSON.stringify(r);},e=>{root.dataset.hclChecks=JSON.stringify({error:e.message+String.fromCharCode(10)+e.stack});}); return true;`, args: [], newSandbox: false});
      for (let n = 0; n < 1600; n++) {
        const read = await driver.send('WebDriver:ExecuteScript', {script: 'return document.documentElement.dataset.hclChecks ?? null;', args: [], newSandbox: false});
        const raw = read && typeof read === 'object' && 'value' in read ? read.value : read;
        if (raw === 'click-start') {
          await driver.send('WebDriver:ExecuteScript', {script: 'delete document.documentElement.dataset.hclChecks;', args: []});
          const el = await driver.send('WebDriver:FindElement', {using: 'css selector', value: '#dl-start'});
          await driver.send('WebDriver:ElementClick', {id: (el.value ?? el)['element-6066-11e4-a52e-4f735466cecf']});
        } else if (raw) { const v = JSON.parse(raw); assert.equal(v.error, undefined, v.error); return v; }
        await pause(250);
      }
      throw Error(`Installed ${phase} checks did not finish.`);
    };
    enable = async () => {
      for (let n = 0; n < 100; n++) {
        const visible = await driver.send('WebDriver:ExecuteScript', {script: 'return document.getElementById("dl-enable").getClientRects().length > 0;', args: []});
        if ((visible.value ?? visible) === true) {
          const el = await driver.send('WebDriver:FindElement', {using: 'css selector', value: '#dl-enable'});
          await driver.send('WebDriver:ElementClick', {id: (el.value ?? el)['element-6066-11e4-a52e-4f735466cecf']});
          break;
        }
        const current = await driver.send('WebDriver:ExecuteAsyncScript', {script: 'chrome.storage.local.get("hclDownloadsExperimental").then(v=>arguments[arguments.length-1](v.hclDownloadsExperimental===true));', args: []});
        if ((current.value ?? current) === true) break;
        await pause(100);
      }
      if (workflows) return;
      // Other fixture modes exercise the engine directly. Workflows use the real Start button.
      await driver.send('WebDriver:ExecuteScript', {script: 'const b=document.createElement("button");b.id="fixture-grant";b.textContent="Grant fixture permission";b.onclick=()=>chrome.permissions.request({permissions:["downloads"]}).then(ok=>{if(ok)b.remove();});document.body.prepend(b);', args: []});
      const el = await driver.send('WebDriver:FindElement', {using: 'css selector', value: '#fixture-grant'});
      await driver.send('WebDriver:ElementClick', {id: (el.value ?? el)['element-6066-11e4-a52e-4f735466cecf']});
      for (let n = 0; n < 100; n++) {
        const granted = await driver.send('WebDriver:ExecuteScript', {script: 'return Boolean(chrome.downloads);', args: []});
        if (granted.value ?? granted) return;
        await pause(100);
      }
      throw Error('The disposable profile did not grant downloads.');
    };
    reload = async () => {
      await driver.send('WebDriver:Navigate', {url: 'about:blank'}); await driver.send('Marionette:SetContext', {value: 'chrome'});
      const r = await driver.send('WebDriver:ExecuteAsyncScript', {script: 'const done=arguments[arguments.length-1];const {AddonManager}=ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");AddonManager.getAddonByID(arguments[0]).then(a=>a.reload()).then(()=>done(true),e=>done(String(e)));', args: [id], newSandbox: true});
      assert.equal(r.value ?? r, true); await driver.send('Marionette:SetContext', {value: 'content'});
    };
    await open();
    if (ordinary) {
      const value = r => r.value ?? r, managerTab = value(await driver.send('WebDriver:GetWindowHandle'));
      await ordinaryChecks(async () => {
        const handle = value(await driver.send('WebDriver:NewWindow', {type: 'tab'})).handle;
        await driver.send('WebDriver:SwitchToWindow', {handle});
        await driver.send('WebDriver:Navigate', {url: 'http://127.0.0.1:' + port + '/home/library'});
        for (let n = 0; n < 60; n++) {
          const r = await driver.send('WebDriver:ExecuteScript', {script: 'return document.documentElement.dataset.hclOrdinaryBridge;', args: []});
          if (value(r) === 'loaded') return;
          await pause(100);
        }
        throw Error('The installed Firefox content script did not load at the synthetic library.');
      }, () => driver.send('WebDriver:SwitchToWindow', {handle: managerTab}));
    } else if (purchaseActivity) {
      await phaseRunner('purchase-activity-seed');
      await reload(); await open();
      for (const c of (await phaseRunner('purchase-activity')).checks) log(c);
    } else if (backupAcceptance) {
      for (const c of (await phaseRunner('backup-kept-first')).checks) log(c);
      await reload(); await open();
      for (const c of (await phaseRunner('backup-kept-reloaded')).checks) log(c);
    } else {
    await enable();
    for (let n = 0; n < 100; n++) { const r = await driver.send('WebDriver:ExecuteAsyncScript', {script: 'chrome.storage.local.get("hclDownloadsExperimental").then(v=>arguments[arguments.length-1](v.hclDownloadsExperimental===true));', args: []}); if ((r.value ?? r) === true) break; await pause(100); }
    log(workflows ? 'the beta was enabled before requesting download permission' : 'the disposable fixture has download permission');
    if (workflows) {
      const value = r => r.value ?? r;
      const managerTab = value(await driver.send('WebDriver:GetWindowHandle'));
      await workflowChecks(async () => {
        const options = value(await driver.send('WebDriver:NewWindow', {type: 'tab'})).handle;
        await driver.send('WebDriver:SwitchToWindow', {handle: options});
        await driver.send('WebDriver:Navigate', {url: new URL('options.html', value(page)).href});
        return options;
      }, async selection => {
        for (let n = 0; n < 100; n++) {
          for (const handle of value(await driver.send('WebDriver:GetWindowHandles'))) {
            await driver.send('WebDriver:SwitchToWindow', {handle});
            if (isLaunch(value(await driver.send('WebDriver:GetCurrentURL')), selection)) return handle;
          }
          await pause(100);
        }
        throw Error('Download Manager tab did not open from Options.');
      });
      await driver.send('WebDriver:SwitchToWindow', {handle: managerTab});
      await workflowEvidence(async () => value(await driver.send('WebDriver:TakeScreenshot', {full: false})));
    } else if (planOnly) {
      for (const c of (await phaseRunner('plan-only')).checks) log(c);
    } else if (backup) {
      const shot = async name => { const r = await driver.send('WebDriver:TakeScreenshot', {full: true}); await backupEvidence(name, Buffer.from(r.value ?? r, 'base64')); };
      for (const c of (await phaseRunner('backup-prepare')).checks) log(c);
      for (const c of (await phaseRunner('backup-inject')).checks) log(c);
      const review = await phaseRunner('backup-review');
      for (const c of review.checks) log(c);
      await shot('backup-firefox-plan.png');
      for (const c of (await phaseRunner('backup-show')).checks) log(c);
      await shot('backup-firefox-summary.png');
      await crossBrowser('firefox', 'chrome');
      for (const c of (await phaseRunner('backup-continuity')).checks) log(c);
      const t = await phaseRunner('backup-throughput'); for (const c of t.checks) log(c);
      console.log('METRICS ' + JSON.stringify(t.metrics)); await backupEvidence('checksum-firefox.json', t.metrics);
      log('a file changing on disk during reading cannot be produced for an in-page selection in Firefox; covered in Chrome');
      if (scale) { const m = await phaseRunner('backup-scale'); for (const c of m.checks) log(c); console.log('SCALE ' + JSON.stringify(m.metrics)); await backupEvidence('scale-firefox.json', m.metrics); const r0 = Date.now(); await open(); console.log('RELOAD ' + JSON.stringify({managerReloadMs: Date.now() - r0})); }
      console.log('Installed Firefox backup checks passed.');
    } else if (manager) await managerChecks(async () => {
      const r = await driver.send('WebDriver:TakeScreenshot', {full: true}); return r.value ?? r;
    }, open, async () => {
      await driver.send('WebDriver:SetWindowRect', {width: 500, height: 820});
      await driver.send('WebDriver:ExecuteScript', {script: 'document.querySelector("[data-view=preferences]").focus();', args: []});
      await driver.send('WebDriver:PerformActions', {actions: [{type: 'key', id: 'manager-keyboard', actions: [{type: 'keyDown', value: '\uE007'}, {type: 'keyUp', value: '\uE007'}]}]});
    });
    else {
    for (const c of (await phaseRunner('main')).checks) log(c);
    for (const c of (await phaseRunner('revoke')).checks) log(c);
    await open(); await enable();
    for (const c of (await phaseRunner('regrant')).checks) log(c);
    // Leave a slow transfer running, then restart the extension mid-download.
    await reload(); log('extension restarted mid-download'); await open();
    }
    }
  } else {
    await mkdir(join(profile, 'Default'));
    await writeFile(join(profile, 'Default', 'Preferences'), JSON.stringify({download: {default_directory: downloads, prompt_for_download: false, directory_upgrade: true}, savefile: {default_directory: downloads}}));
    child = spawn(binary, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', `--user-data-dir=${profile}`, '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', 'about:blank'], {windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe']});
    driver = chromePipe(child);
    const prefs = JSON.parse(await readFile(join(profile, 'Default', 'Preferences'), 'utf8'));
    assert.equal(prefs.download.default_directory, downloads, 'Chrome must use the disposable download directory');
    const installed = await driver.send('Extensions.loadUnpacked', {path: extension});
    const target = await driver.send('Target.createTarget', {url: `chrome-extension://${installed.id}/downloads.html`});
    const session = (await driver.send('Target.attachToTarget', {targetId: target.targetId, flatten: true})).sessionId;
    const ready = async () => { for (let n = 0; n < 200; n++) { try { const r = await driver.send('Runtime.evaluate', {expression: 'document.readyState==="complete"&&!!globalThis.LibraryDownloads', returnByValue: true}, session); if (r.result.value) return; } catch {} await pause(30); } throw Error('downloads.html did not load'); };
    await ready();
    phaseRunnerRef = phaseRunner = async (phase, tab = session) => {
      await driver.send('Runtime.evaluate', {expression: checksSource + `; delete document.documentElement.dataset.hclChecks; installedDownloadChecks(${JSON.stringify(phase)},${JSON.stringify(config)}).then(r=>{document.documentElement.dataset.hclChecks=JSON.stringify(r);},e=>{document.documentElement.dataset.hclChecks=JSON.stringify({error:e.message+'\\n'+e.stack});}); true`, returnByValue: true}, tab);
      for (let n = 0; n < 1600; n++) { const r = await driver.send('Runtime.evaluate', {expression: 'document.documentElement.dataset.hclChecks ?? null', returnByValue: true}, tab); if (r.result.value) { const v = JSON.parse(r.result.value); assert.equal(v.error, undefined, v.error); return v; } await pause(250); }
      throw Error(`Installed ${phase} checks did not finish.`);
    };
    if (ordinary) {
      await ordinaryChecks(async () => {
        const opened = await driver.send('Target.createTarget', {url: 'http://127.0.0.1:' + port + '/home/library'});
        const tab = (await driver.send('Target.attachToTarget', {targetId: opened.targetId, flatten: true})).sessionId;
        for (let n = 0; n < 60; n++) {
          const r = await driver.send('Runtime.evaluate', {expression: 'document.documentElement.dataset.hclOrdinaryBridge === "loaded"', returnByValue: true}, tab);
          if (r.result.value) return;
          await pause(100);
        }
        throw Error('The synthetic provider tab did not load.');
      }, () => driver.send('Target.activateTarget', {targetId: target.targetId}));
    } else if (purchaseActivity) {
      await phaseRunner('purchase-activity-seed');
      await driver.send('ServiceWorker.enable', {}, session);
      await driver.send('ServiceWorker.stopAllWorkers', {}, session);
      await driver.send('Page.enable', {}, session);
      await driver.send('Page.reload', {}, session);
      await ready();
      for (const c of (await phaseRunner('purchase-activity')).checks) log(c);
    } else if (backupAcceptance) {
      for (const c of (await phaseRunner('backup-kept-first')).checks) log(c);
      await driver.send('ServiceWorker.enable', {}, session);
      await driver.send('ServiceWorker.stopAllWorkers', {}, session);
      await driver.send('Page.enable', {}, session);
      await driver.send('Page.reload', {}, session);
      await ready();
      for (const c of (await phaseRunner('backup-kept-reloaded')).checks) log(c);
    } else if (workflows) {
      const attach = async targetId => (await driver.send('Target.attachToTarget', {targetId, flatten: true})).sessionId;
      const loaded = async (targetId, pathname) => {
        const tab = await attach(targetId);
        for (let n = 0; n < 120; n++) {
          const r = await driver.send('Runtime.evaluate', {expression: 'document.readyState === "complete" && location.pathname === ' + JSON.stringify(pathname), returnByValue: true}, tab).catch(() => null);
          if (r?.result?.value) return tab;
          await pause(100);
        }
        throw Error('Extension page did not finish loading: ' + pathname);
      };
      await workflowChecks(async () => loaded((await driver.send('Target.createTarget', {url: 'chrome-extension://' + installed.id + '/options.html'})).targetId, '/options.html'),
        async selection => {
          for (let n = 0; n < 100; n++) {
            const targets = (await driver.send('Target.getTargets')).targetInfos;
            const opened = targets.find(t => t.type === 'page' && t.url && isLaunch(t.url, selection));
            if (opened) return loaded(opened.targetId, '/downloads.html');
            await pause(100);
          }
          throw Error('Download Manager tab did not open from Options.');
        });
      await driver.send('Target.activateTarget', {targetId: target.targetId});
      await workflowEvidence(async () => (await driver.send('Page.captureScreenshot', {format: 'png'}, session)).data);
    } else if (planOnly) {
      await driver.send('Browser.setDownloadBehavior', {behavior: 'deny'});
      for (const c of (await phaseRunner('plan-only')).checks) log(c);
    } else if (backup) {
      const shot = async name => { const {cssContentSize} = await driver.send('Page.getLayoutMetrics', {}, session); await backupEvidence(name, Buffer.from((await driver.send('Page.captureScreenshot', {format: 'png', captureBeyondViewport: true, clip: {...cssContentSize, scale: 1}}, session)).data, 'base64')); };
      for (const c of (await phaseRunner('backup-prepare')).checks) log(c);
      // A real directory selection: the chooser opened by a click on the folder input is answered
      // with the disposable backup folder, so the page reads the files from disk.
      await driver.send('Page.enable', {}, session);
      await driver.send('Page.setInterceptFileChooserDialog', {enabled: true}, session);
      let chooser = null; const off = driver.on(e => { if (e.method === 'Page.fileChooserOpened' && e.sessionId === session) chooser = e.params; });
      await driver.send('Runtime.evaluate', {expression: 'document.getElementById("dl-backup-input").click()', userGesture: true}, session);
      for (let n = 0; n < 100 && !chooser; n++) await pause(50);
      off(); assert(chooser?.backendNodeId, 'the folder chooser opened');
      await driver.send('DOM.setFileInputFiles', {backendNodeId: chooser.backendNodeId, files: [backupDir]}, session);
      await driver.send('Page.setInterceptFileChooserDialog', {enabled: false}, session);
      log('the backup folder was chosen through the folder input and read from disk');
      const review = await phaseRunner('backup-review');
      for (const c of review.checks) log(c);
      await shot('backup-chrome-plan.png');
      for (const c of (await phaseRunner('backup-show')).checks) log(c);
      await shot('backup-chrome-summary.png');
      await crossBrowser('chrome', 'firefox');
      for (const c of (await phaseRunner('backup-continuity')).checks) log(c);
      const t = await phaseRunner('backup-throughput'); for (const c of t.checks) log(c);
      console.log('METRICS ' + JSON.stringify(t.metrics)); await backupEvidence('checksum-chrome.json', t.metrics);
      // The file changes on disk while it is being read.
      await phaseRunner('backup-modify-start'); await pause(150);
      await (await import('node:fs/promises')).appendFile(join(backupDir, 'big', 'large.bin'), Buffer.alloc(1024, 9));
      for (const c of (await phaseRunner('backup-modify-finish')).checks) log(c);
      // Nothing was written into the backup folder by the extension.
      const listed = (await readdir(backupDir, {recursive: true, withFileTypes: true})).filter(e => e.isFile()).map(e => join(e.parentPath ?? e.path, e.name).slice(backupDir.length + 1).replace(/\\/gu, '/')).sort();
      assert.deepEqual(listed, [...config.listing.map(x => x.path.slice('HumbleBundles_New/'.length)), 'big/large.bin'].sort(), 'the backup folder holds only the files the test created');
      log('the extension wrote nothing into the checked folder');
      if (scale) {
        const m = await phaseRunner('backup-scale'); for (const c of m.checks) log(c); console.log('SCALE ' + JSON.stringify(m.metrics));
        // A 20,000-file folder on disk, selected through a folder input.
        const big = join(temporary, 'ScaleBackup'), t0 = Date.now();
        for (let b = 0; b < 200; b++) { const dir = join(big, 'Books', 'Comics', 'Bundle' + b); await mkdir(dir, {recursive: true}); await Promise.all(Array.from({length: 100}, (_, i) => writeFile(join(dir, 'file-' + i + '.epub'), 'x'))); }
        const written = Date.now() - t0;
        await driver.send('Page.setInterceptFileChooserDialog', {enabled: true}, session);
        let chooser = null; const off = driver.on(e => { if (e.method === 'Page.fileChooserOpened' && e.sessionId === session) chooser = e.params; });
        await driver.send('Runtime.evaluate', {expression: 'document.getElementById("hcl-scale-input").click()', userGesture: true}, session);
        for (let n = 0; n < 100 && !chooser; n++) await pause(50);
        off(); const s0 = Date.now();
        await driver.send('DOM.setFileInputFiles', {backendNodeId: chooser.backendNodeId, files: [big]}, session);
        const selectMs = Date.now() - s0;
        await driver.send('Page.setInterceptFileChooserDialog', {enabled: false}, session);
        const i = await phaseRunner('backup-scale-input'); for (const c of i.checks) log(c); { await driver.send('Page.enable', {}, session); const r0 = Date.now(); await driver.send('Page.reload', {}, session); await ready(); console.log('RELOAD ' + JSON.stringify({managerReloadMs: Date.now() - r0})); }
        const metrics = {...m.metrics, diskFolderFilesWrittenMs: written, folderInputSelectMs: selectMs, ...i.metrics};
        console.log('SCALE-INPUT ' + JSON.stringify(i.metrics) + ' select ' + selectMs + ' ms');
        await backupEvidence('scale-chrome.json', metrics);
      }
      console.log('Installed Chrome backup checks passed.');
    } else if (manager) await managerChecks(async () => {
      const {cssContentSize} = await driver.send('Page.getLayoutMetrics', {}, session);
      return (await driver.send('Page.captureScreenshot', {format: 'png', captureBeyondViewport: true,
        clip: {...cssContentSize, scale: 1}}, session)).data;
    }, async () => {
      await driver.send('Page.enable', {}, session);
      await driver.send('Page.reload', {}, session);
      await ready();
    }, async () => {
      await driver.send('Emulation.setDeviceMetricsOverride', {width: 500, height: 820, deviceScaleFactor: 1, mobile: false}, session);
      await driver.send('Page.bringToFront', {}, session);
      await driver.send('Runtime.evaluate', {expression: 'document.querySelector("[data-view=preferences]").focus();'}, session);
      await driver.send('Input.dispatchKeyEvent', {type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13}, session);
      await driver.send('Input.dispatchKeyEvent', {type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13}, session);
    });
    else if (humble) {
      for (const c of (await phaseRunner('seed')).checks) log(c);
      const tab = await driver.send('Target.createTarget', {url: 'about:blank'});
      const hs = (await driver.send('Target.attachToTarget', {targetId: tab.targetId, flatten: true})).sessionId;
      driver.on(event => { if (event.method === 'Fetch.requestPaused' && event.sessionId === hs) serveHumble(event.params).then(r => driver.send('Fetch.fulfillRequest', {requestId: event.params.requestId, ...r}, hs)).catch(() => {}); });
      await driver.send('Fetch.enable', {patterns: [{urlPattern: 'https://www.humblebundle.com/*'}]}, hs); await driver.send('Page.enable', {}, hs);
      await driver.send('Page.navigate', {url: 'https://www.humblebundle.com/home/library/purchase-1'}, hs);
      const result = await phaseRunner('humble');
      for (const c of result.checks) log(c);
      const posts = humbleRequests.filter(r => r.method === 'POST');
      assert.equal(posts.length, 3, 'one signing request per file');
      assert(posts.every(r => r.action === HUMBLE_ACTION && /^\[\["item-[12]"\]\]$/u.test(r.body)), 'signing used the discovered action and one entitlement: ' + JSON.stringify(posts));
      assert(humbleRequests.some(r => r.path === '/_next/static/chunks/product-downloads.js'), 'the action was discovered from the page chunk');
      log('signing used the action discovered from the page, one entitlement per request');
      for (const target of new Set(result.targets)) assert.equal((await stat(join(downloads, ...target.split('/')))).size, SIZES[target.split('/').at(-1)], target);
      log('files on disk match their served sizes');
      console.log('Installed Chrome Humble-page download checks passed.');
    } else {
    for (const c of (await phaseRunner('main')).checks) log(c);
    const workers = async () => (await driver.send('Target.getTargets')).targetInfos.filter(t => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${installed.id}`));
    assert((await workers()).length > 0, 'the service worker should be running');
    await driver.send('ServiceWorker.enable', {}, session); await driver.send('ServiceWorker.stopAllWorkers', {}, session);
    let stopped = false; for (let n = 0; n < 100 && !stopped; n++) { stopped = (await workers()).length === 0; if (!stopped) await pause(30); }
    assert(stopped, 'the service worker should stop'); log('extension service worker stopped mid-download');
    await driver.send('Page.enable', {}, session); await driver.send('Page.reload', {}, session); await ready();
    }
  }
  if (planOnly || backupAcceptance || purchaseActivity) assert.equal(requests.length, 0, 'plan-only checks make no native transfer requests');
  if (!humble && !manager && !backup && !planOnly && !workflows) {
  const final = await phaseRunner('restart');
  for (const c of final.checks) log(c);
  // The files themselves, in the disposable download directory.
  for (const target of new Set(final.targets)) {
    const name = target.split('/').at(-1), path = join(downloads, ...target.split('/'));
    assert.equal((await stat(path)).size, SIZES[name], `${target} has the served size`);
  }
  const shelf = await readdir(join(downloads, 'Humble Library', 'Mixed media', 'Humble Book Bundle_ Synthetic Shelf'));
  assert(shelf.includes('prose.epub') && shelf.some(n => /^prose ?\(1\)\.epub$/u.test(n)), 'the redownload kept the first copy: ' + shelf.join(', '));
  assert(!shelf.includes('prose.pdf'), 'the unselected format was not downloaded');
  assert(requests.every(r => r.token === 'SYNTHETIC_SECRET'), 'every transfer used a provider-issued link');
  log(`files on disk match their served sizes (${new Set(final.targets).size} distinct targets; the browser kept existing files)`);
  for (const c of (await phaseRunner('tabs')).checks) log(c);
  // Browser download history removed, and completed files changed on disk outside the browser.
  const cleared = await phaseRunner('native-history-prepare'); for (const c of cleared.checks) log(c);
  // Each first copy, found by name in the disposable download directory (and only there).
  const fsp = await import('node:fs/promises'), saved = (await fsp.readdir(downloads, {recursive: true, withFileTypes: true})).filter(e => e.isFile()).map(e => join(e.parentPath ?? e.path, e.name));
  const find = name => { const p = saved.find(x => x.split(/[\\/]/u).at(-1) === name); assert(p && p.startsWith(downloads), name + ' in the download directory'); return p; };
  await fsp.rm(find('comic vol 1.cbz'));
  const c2 = find('comic vol 2.cbz'); await fsp.rename(c2, join(c2, '..', 'renamed.cbz'));
  await fsp.mkdir(join(downloads, 'moved'), {recursive: true}); await fsp.rename(find('expiring.epub'), join(downloads, 'moved', 'expiring.epub'));
  const prose = find('prose.epub'); await fsp.writeFile(prose, Buffer.alloc((await stat(prose)).size, 0x5a));
  log('completed files removed, renamed, moved and replaced on disk outside the browser');
  const after = await phaseRunner('native-history-check'); for (const c of after.checks) log(c); console.log('PRESENCE ' + JSON.stringify(after.presence));
  console.log(`Installed ${firefox ? 'Firefox' : 'Chrome'} download checks passed.`);
  }
} finally {
  try { if (firefox) await driver?.send('Marionette:Quit', {flags: ['eForceQuit']}); else await driver?.send('Browser.close'); } catch {}
  child?.kill(); server.close();
  await pause(500); await rm(temporary, {recursive: true, force: true, maxRetries: 5, retryDelay: 200}).catch(() => {});
}
