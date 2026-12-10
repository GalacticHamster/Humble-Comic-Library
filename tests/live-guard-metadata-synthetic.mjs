// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
// Synthetic validation of the independent limits for a metadata-only live run (no download may
// start), in installed Chrome or Firefox with the release-built package (Chrome: downloads required,
// as in the Chrome validation package), a disposable profile and download directory, and a local
// HTTPS server that stands in for the provider hosts (Chrome: host resolver rules; Firefox: a local
// proxy that tunnels only the provider hosts to it). Checks that:
//   - requests made by the extension's content script are told apart from the page's own requests
//     (Chrome: the initiator's script, attributed to the content-script file; Firefox: the triggering
//     principal, attributed to the content script);
//   - automated-request spacing, in-flight, budget, status, sign-out, signing and blocked-host limits
//     stop the run, and page traffic alone never does;
//   - any native download start, the extension's or not, stops a run that allows none;
//   - a background restart is recorded without stopping a run that allows restarts.
//   node tests/live-guard-metadata-synthetic.mjs [--firefox] [--out <file.json>]
// The download-start and background-restart scenarios run in Chrome; Firefox download limits are
// covered by tests/live-guard-synthetic.mjs --firefox.
import assert from 'node:assert/strict';
import {createServer} from 'node:https';
import {createServer as createPlainServer} from 'node:http';
import net from 'node:net';
import {execFileSync} from 'node:child_process';
import {mkdtemp, mkdir, readFile, writeFile, rm} from 'node:fs/promises';
import fs from 'node:fs';
import {join, resolve, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {setTimeout as pause} from 'node:timers/promises';
import {validatePolicy, createGuard} from './live-guard/core.mjs';
import {openSession, enforce} from './live-guard/session.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outArg = process.argv.indexOf('--out'), OUT = outArg > 0 ? process.argv[outArg + 1] : null, firefox = process.argv.includes('--firefox');
const temporary = await mkdtemp(join(tmpdir(), 'hb-metadata-guard-')), profile = join(temporary, 'profile'), downloads = join(temporary, 'downloads'), extension = join(temporary, 'extension'), stage = join(temporary, 'package');
const openssl = ['C:/Program Files/Git/usr/bin/openssl.exe', 'openssl'].find(p => p === 'openssl' || fs.existsSync(p));
// Throwaway certificates for the stand-in hosts: a test CA and a server certificate it signs. Chrome
// is told to accept any certificate; Firefox (which treats the provider host strictly) trusts the
// test CA in its disposable profile only.
const ssl = a => execFileSync(openssl, a, {stdio: 'pipe', windowsHide: true});
ssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=HB synthetic test CA', '-keyout', join(temporary, 'ca-key.pem'), '-out', join(temporary, 'ca.pem')]);
ssl(['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=www.humblebundle.com', '-keyout', join(temporary, 'key.pem'), '-out', join(temporary, 'leaf.csr')]);
await writeFile(join(temporary, 'leaf.ext'), 'basicConstraints=CA:FALSE\nsubjectAltName=DNS:www.humblebundle.com,DNS:cdn.humble.com\nextendedKeyUsage=serverAuth\n');
ssl(['x509', '-req', '-in', join(temporary, 'leaf.csr'), '-CA', join(temporary, 'ca.pem'), '-CAkey', join(temporary, 'ca-key.pem'), '-CAcreateserial', '-days', '1', '-out', join(temporary, 'cert.pem'), '-extfile', join(temporary, 'leaf.ext')]);

const seen = [];
let serviceWorker = false;
const server = createServer({key: await readFile(join(temporary, 'key.pem')), cert: await readFile(join(temporary, 'cert.pem'))}, (req, res) => {
  const u = new URL(req.url, 'https://x');
  seen.push({method: req.method, path: u.pathname, host: req.headers.host});
  // A pass-through service worker, registered by the Library page when the run asks for one.
  if (u.pathname === '/sw.js') { res.writeHead(200, {'Content-Type': 'text/javascript'}); res.end("self.addEventListener('install', e => self.skipWaiting()); self.addEventListener('activate', e => e.waitUntil(self.clients.claim())); self.addEventListener('fetch', e => e.respondWith(fetch(e.request)));"); return; }
  if (u.pathname === '/home/library' && serviceWorker) {
    res.writeHead(200, {'Content-Type': 'text/html'});
    res.end('<!doctype html><title>Library</title><body><main>Library</main><script>navigator.serviceWorker.register("/sw.js")</script></body>'); return;
  }
  if (u.pathname === '/home/library') {
    // A page with its own script traffic. The extension's Library panel installs itself here.
    res.writeHead(200, {'Content-Type': 'text/html'});
    res.end('<!doctype html><title>Library</title><body><main>Library</main><script>fetch("/page-own?a=1");fetch("/page-forbidden");</script></body>'); return;
  }
  if (u.pathname === '/rate') { res.writeHead(429, {'Retry-After': '60'}); res.end(); return; }
  if (u.pathname === '/page-forbidden') { res.writeHead(403); res.end(); return; }
  if (u.pathname === '/redirect-login') { res.writeHead(302, {Location: '/login?goto=%2Fhome%2Flibrary'}); res.end(); return; }
  if (u.pathname === '/file.bin') { res.writeHead(200, {'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="file.bin"', 'Content-Length': 2000}); res.end(Buffer.alloc(2000, 1)); return; }
  if (u.pathname === '/slow') { setTimeout(() => { res.writeHead(200); res.end('ok'); }, 1500); return; }
  res.writeHead(u.pathname.startsWith('/home/library/') && req.method === 'POST' ? 200 : 204); res.end();
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
// Firefox: a proxy that tunnels only the stand-in provider hosts to the local server.
const proxy = createPlainServer((req, res) => { res.writeHead(403); res.end(); });
proxy.on('connect', (req, client) => {
  const [host] = String(req.url).split(':');
  if (!['www.humblebundle.com', 'cdn.humble.com'].includes(host)) { client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
  const upstream = net.connect(port, '127.0.0.1', () => { client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); upstream.pipe(client); client.pipe(upstream); });
  upstream.on('error', () => client.destroy()); client.on('error', () => upstream.destroy());
});
await new Promise(r => proxy.listen(0, '127.0.0.1', r));
const proxyPort = proxy.address().port;

// The release-built package (Chrome: downloads required, as the Chrome validation package has it).
execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts/package-release.ps1'), '-Target', firefox ? 'Firefox' : 'Chrome', '-OutputDirectory', stage], {windowsHide: true, stdio: 'pipe'});
const version = JSON.parse(await readFile(join(root, 'manifest.json'), 'utf8')).version;
execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath $env:HB_ZIP -DestinationPath $env:HB_DIR -Force'], {windowsHide: true, env: {...process.env, HB_ZIP: join(stage, `Humble-Comic-Library-${version}${firefox ? '-firefox' : ''}.zip`), HB_DIR: extension}});
if (!firefox) { const m = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8')); m.permissions.push('downloads'); delete m.optional_permissions; await writeFile(join(extension, 'manifest.json'), JSON.stringify(m)); }

const results = [], log = m => console.log('  ' + m);
// The metadata-only policy: nothing may start, every native start (the extension's or not) counts.
const policyFor = (overrides = {}) => { const v = validatePolicy({maxStarts: 0, maxDistinctFiles: 0, maxTotalBytes: 0, maxFileBytes: 0, maxElapsedMs: 3600000, maxConcurrent: 0, maxRetriesPerFile: 0, maxRequestsPerMinute: 75, stallMs: 60000,
  destinations: [downloads], files: [], providerHosts: ['www.humblebundle.com'], blockedHosts: ['humble.com'], countUnrelated: true, stopOnRestart: false,
  automated: {budget: 50, minSpacingMs: 900, maxInFlight: 1, maxServerErrors: 3, stopStatuses: [401, 403, 429, 503]}, ...overrides}); assert(v.ok, JSON.stringify(v.errors)); return v.policy; };
let session;
try {
  session = firefox
    ? await openSession({browser: 'firefox', profile, extension, downloads, trustCertificates: [await readFile(join(temporary, 'ca.pem'), 'utf8')], firefoxPrefs: {'network.proxy.type': 1, 'network.proxy.ssl': '127.0.0.1', 'network.proxy.ssl_port': proxyPort, 'network.proxy.http': '127.0.0.1', 'network.proxy.http_port': proxyPort, 'network.proxy.no_proxies_on': '', 'network.proxy.allow_hijacking_localhost': true, 'network.dns.disablePrefetch': true, 'network.prefetch-next': false}})
    : await openSession({browser: 'chrome', profile, extension, downloads, args: [`--host-resolver-rules=MAP www.humblebundle.com 127.0.0.1:${port}, MAP cdn.humble.com 127.0.0.1:${port}`, '--ignore-certificate-errors']});
  const ext = (expression, options) => session.observerEval(expression, options);
  const extFetch = (path, init = {}) => ext(`fetch(${JSON.stringify('https://www.humblebundle.com' + path)}, ${JSON.stringify(init)}).then(r => r.status, e => 'error ' + e.message)`);
  async function scenario(name, {expect, overrides = {}, phase = null, act, settle = 2500, extra = async () => ({})}) {
    session.net.splice(0); session.requests.splice(0); session.events.splice(0);
    const guard = createGuard(policyFor(overrides)); if (phase) guard.phase(...phase);
    const t0 = Date.now(), net = []; let acted = false, stoppedAt = null;
    const summary = await enforce(session, guard, {destinations: [downloads], revoke: false, traffic: true, onNet: n => net.push(n), log,
      until: async ({stopped}) => {
        if (!acted) { acted = true; await act(); return false; }
        if (stopped && stoppedAt === null) stoppedAt = Date.now();
        return stopped ? Date.now() - stoppedAt > 800 : Date.now() - t0 > settle;
      }});
    const codes = [...new Set(summary.violations.map(v => v.code))], ok = expect === null ? !summary.stopped : [].concat(expect).every(c => codes.includes(c));
    const r = {name, expect, codes, ok, stopMs: stoppedAt ? stoppedAt - t0 : null, traffic: summary.traffic, starts: summary.starts, ...await extra({summary, net})};
    results.push(r);
    console.log((r.ok && r.extraOk !== false ? 'PASS ' : 'FAIL ') + name + ' :: ' + JSON.stringify({codes, phases: summary.traffic.phases, starts: summary.starts, ...(r.detail ? {detail: r.detail} : {})}));
    for (const d of await ext(`(await chrome.downloads.search({ state: 'in_progress' })).map(d => d.id)`).catch(() => [])) await ext(`chrome.downloads.cancel(${d})`).catch(() => {});
    return r;
  }
  // 1. The content script's request is automated and attributed to its file; the page's own are not.
  let library;
  await scenario('content-script requests are automated, page requests are page traffic', {expect: null, settle: 9000, phase: ['ownership-sync', 50],
    act: async () => {
      library = await session.openPage('https://www.humblebundle.com/home/library');
      // The extension's Library panel: confirm the account and start a full sync (its first request
      // reads the Library page; the stand-in page has no Library data, so the sync stops there).
      for (let n = 0; n < 100; n++) { if (await session.pageEval(library.session, `Boolean(document.querySelector('#hcl-library-sync [data-action="full"]') && !document.querySelector('#hcl-library-sync [data-action="full"]').hidden)`).catch(() => false)) break; await pause(100); }
      await session.pageEval(library.session, `(() => { const p = document.querySelector('#hcl-library-sync'); const c = p.querySelector('.hcl-sync-confirm input'); if (c && !c.checked) c.click(); p.querySelector('[data-action="full"]').click(); return true; })()`, {userGesture: true});
    },
    extra: async ({summary, net}) => {
      const p = summary.traffic.phases['ownership-sync'] ?? {}, requests = net.filter(n => n.kind === 'request');
      const own = requests.filter(n => n.automated).map(n => ({path: new URL(n.url).pathname, script: n.script}));
      const page = requests.filter(n => !n.automated && n.url.startsWith('https://www.humblebundle.com/')).map(n => new URL(n.url).pathname);
      const extraOk = own.some(o => o.path === '/home/library' && o.script === 'library-entitlements.js') && page.includes('/home/library') && page.includes('/page-own') && !own.some(o => o.path === '/page-own') && p.page >= 2;
      return {extraOk, detail: {automated: own, page: [...new Set(page)], initiators: session.initiators ?? null}};
    }});
  // 1b. A service worker on the page intercepts the content script's request and makes the network
  //     request itself: still one automated request, answered and finished (no request left in flight).
  serviceWorker = true;
  let swPage;
  await scenario('a content-script request intercepted by the page\'s service worker stays attributed and finishes', {expect: null, settle: 9000, phase: ['ownership-sync', 50],
    act: async () => {
      swPage = await session.openPage('https://www.humblebundle.com/home/library');
      for (let n = 0; n < 50; n++) { if (await session.pageEval(swPage.session, 'Boolean(navigator.serviceWorker && navigator.serviceWorker.controller)').catch(() => false)) break; await pause(200); if (n === 20) await session.pageEval(swPage.session, 'location.reload()').catch(() => {}); }
      for (let n = 0; n < 100; n++) { if (await session.pageEval(swPage.session, `Boolean(document.querySelector('#hcl-library-sync [data-action="full"]') && !document.querySelector('#hcl-library-sync [data-action="full"]').hidden)`).catch(() => false)) break; await pause(200); }
      await session.pageEval(swPage.session, `(() => { const p = document.querySelector('#hcl-library-sync'); const c = p.querySelector('.hcl-sync-confirm input'); if (c && !c.checked) c.click(); p.querySelector('[data-action="full"]').click(); return true; })()`);
    },
    extra: async ({summary, net}) => {
      const p = summary.traffic.phases['ownership-sync'] ?? {}, controlled = await session.pageEval(swPage.session, 'Boolean(navigator.serviceWorker.controller)').catch(() => null);
      const own = net.filter(n => n.kind === 'request' && n.automated).map(n => ({path: new URL(n.url).pathname, script: n.script}));
      const extraOk = controlled === true && own.some(o => o.path === '/home/library' && o.script === 'library-entitlements.js') && own.every(o => o.script === 'library-entitlements.js') && (p.statuses?.['200'] ?? 0) === own.length && summary.traffic.inFlight === 0;
      return {extraOk, detail: {controlled, automated: own, statuses: p.statuses, inFlight: summary.traffic.inFlight}};
    }});
  serviceWorker = false;
  // 2. Page traffic alone (reloads, a 403 on a page resource) never stops a run.
  await scenario('page traffic alone, including a page 403, does not stop', {expect: null, settle: 4000, act: async () => { for (let i = 0; i < 4; i++) { await session.pageEval(library.session, 'fetch("/page-own?b=" + Math.random()).then(r => r.status)'); } await session.pageEval(library.session, 'fetch("/page-forbidden").then(r => r.status)'); }});
  // 3. Automated requests closer than the spacing, and two at once.
  await scenario('automated requests too close together and concurrent', {expect: ['automated-spacing', 'automated-in-flight'], act: async () => { await ext(`Promise.all([fetch('https://www.humblebundle.com/slow'), fetch('https://www.humblebundle.com/x2')]).then(() => true)`); }});
  // 4. The phase budget.
  await scenario('more automated requests than the phase budget', {expect: 'automated-budget', phase: ['metadata', 2], settle: 6000, act: async () => { for (let i = 0; i < 3; i++) { await extFetch('/budget?' + i); await pause(1100); } }});
  // 5. Statuses that stop a run: 429 from an automated request, and 429 on page traffic.
  await scenario('an automated request answered 429', {expect: 'provider-status', act: async () => { await extFetch('/rate'); }});
  await scenario('a page request answered 429', {expect: 'provider-status', act: async () => { await session.pageEval(library.session, 'fetch("/rate").then(r => r.status)'); }});
  // 6. A redirect to the sign-in page.
  await scenario('an automated request redirected to sign-in', {expect: 'signed-out', act: async () => { await extFetch('/redirect-login', {redirect: 'manual'}); }});
  // 7. A signing request (the server action posted to a purchase detail route), from the page or the extension.
  await scenario('a signing request from the page', {expect: 'signing-attempt', act: async () => { await session.pageEval(library.session, `fetch('/home/library/abc123', { method: 'POST', headers: { 'Next-Action': 'deadbeef' }, body: '[["x"]]' }).then(r => r.status)`); }});
  await scenario('a signing request from the extension', {expect: 'signing-attempt', act: async () => { await extFetch('/home/library/abc123', {method: 'POST', headers: {'Next-Action': 'deadbeef'}, body: '[["x"]]'}); }});
  // 8. Any request to a download host.
  await scenario('a request to a download host', {expect: 'blocked-host', act: async () => { await ext(`fetch('https://cdn.humble.com/file.epub?sig=secret').then(r => r.status, e => 'error')`); }});
  // 9. Native starts: the extension's and the page's, and background restarts (Chrome; see the header).
  if (!firefox) {
  await scenario('a download the extension starts', {expect: ['starts', 'unexpected-file'], act: async () => { await ext(`chrome.downloads.download({ url: 'https://www.humblebundle.com/file.bin', filename: 'meta-case/file.bin', saveAs: false, conflictAction: 'uniquify' }).then(String)`); }});
  await scenario('a download the page starts', {expect: ['starts', 'unexpected-file'], act: async () => { await session.pageDownload('https://www.humblebundle.com/file.bin'); }});
  // 10. A background restart with restarts allowed: recorded, no stop.
  await scenario('a background restart in a run that allows restarts', {expect: null, settle: 4000, act: async () => { await session.stopBackground(); }});
  // Negative control: the same restart where restarts are not allowed.
  }
  if (!firefox) await scenario('a background restart in a run that does not allow restarts (control)', {expect: 'restart', overrides: {stopOnRestart: true}, settle: 6000, act: async () => { await ext(`chrome.runtime.sendMessage({ type: 'HCL_DL', op: 'state' }).then(() => true, () => false)`); await pause(1500); await session.stopBackground(); }});
} finally {
  await session?.close(); server.close(); proxy.close(); await pause(800);
  await rm(temporary, {recursive: true, force: true, maxRetries: 5, retryDelay: 200}).catch(() => {});
}
// The server saw no query string, header or body in any result above: results keep paths only.
if (OUT) await writeFile(OUT, JSON.stringify({browser: firefox ? 'firefox' : 'chrome', results, serverRequests: seen.length}, null, 2));
const failed = results.filter(r => !r.ok || r.extraOk === false);
assert.equal(failed.length, 0, 'scenarios: ' + JSON.stringify(failed.map(f => f.name)));
console.log(`${results.length} metadata-guard scenarios passed in ${firefox ? 'Firefox' : 'Chrome'}.`);
