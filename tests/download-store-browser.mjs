// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
// Download storage in installed browsers: the store contract against real IndexedDB, and
// performance measurements of the engine's storage operations.
//
//   node tests/download-store-browser.mjs [--firefox] [--perf] [--out <file.json>]
//
// A local page loads download-store.js (and, with --perf, download-core.js and the benchmark).
// Disposable profile; synthetic data only.
import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import {createServer} from 'node:http';
import {readFile, writeFile, mkdtemp, rm, access} from 'node:fs/promises';
import {join, resolve, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {setTimeout as pause} from 'node:timers/promises';
import {chromePipe, firefoxMarionette, freePort} from './native-protocol.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), firefox = process.argv.includes('--firefox'), perf = process.argv.includes('--perf');
const outArg = process.argv.indexOf('--out'), OUT = outArg > 0 ? process.argv[outArg + 1] : null;
const storeFirefox = () => { if (process.platform !== 'win32') return []; try { const l = execFileSync('powershell.exe', ['-NoProfile', '-Command', '(Get-AppxPackage -Name Mozilla.Firefox).InstallLocation'], {windowsHide: true, encoding: 'utf8'}).trim(); return l ? [join(l, 'VFS/ProgramFiles/Firefox Package Root/firefox.exe')] : []; } catch { return []; } };
const candidates = firefox ? [process.env.FIREFOX_BIN, 'C:/Program Files/Mozilla Firefox/firefox.exe', ...storeFirefox()] : [process.env.CHROME_BIN, 'C:/Program Files/Google/Chrome/Application/chrome.exe'];
let binary; for (const c of candidates.filter(Boolean)) try { await access(c); binary = c; break; } catch {}
if (!binary) throw Error('No browser binary found.');

const FILES = {'/download-store.js': 'download-store.js', '/download-paths.js': 'download-paths.js', '/download-core.js': 'download-core.js', '/download-migrate.js': 'download-migrate.js', '/contract.js': 'tests/download-store-contract.js', '/bench.js': 'tests/download-store-bench.js'};
const scripts = ['/download-store.js', '/contract.js', ...(perf ? ['/download-paths.js', '/download-core.js', '/download-migrate.js', '/bench.js'] : [])];
const page = '<!doctype html><meta charset="utf-8"><title>store</title>' + scripts.map(s => `<script src="${s}"></script>`).join('');
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  if (path === '/') { res.writeHead(200, {'Content-Type': 'text/html'}); res.end(page); return; }
  if (FILES[path]) { res.writeHead(200, {'Content-Type': 'text/javascript'}); res.end(await readFile(join(root, FILES[path]))); return; }
  res.writeHead(404); res.end();
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;
const temporary = await mkdtemp(join(tmpdir(), 'hcl-store-browser-')), profile = join(temporary, 'profile');
const RUN = `(async () => {
  const S = globalThis.LibraryDownloadStore; let n = 0;
  const contract = await storeContract(() => S.indexedDB(indexedDB, 'contract-' + (++n) + '-' + Date.now()), S);
  contract.push(...await storeUpgrade(S));
  const bench = ${perf} ? await storeBench(S) : null;
  return {contract, bench, userAgent: navigator.userAgent};
})()`;
let child, driver, result;
try {
  if (firefox) {
    const mport = await freePort();
    await (await import('node:fs/promises')).mkdir(profile, {recursive: true});
    await writeFile(join(profile, 'user.js'), [['marionette.port', mport], ['browser.shell.checkDefaultBrowser', false], ['toolkit.telemetry.enabled', false], ['datareporting.healthreport.uploadEnabled', false]].map(([k, v]) => `user_pref("${k}", ${v});`).join('\n') + '\n');
    child = spawn(binary, ['--headless', '--no-remote', '--profile', profile, '--marionette', 'about:blank'], {windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']}); child.on('error', () => {});
    driver = await firefoxMarionette(mport);
    await driver.send('WebDriver:NewSession', {capabilities: {alwaysMatch: {browserName: 'firefox'}}});
    await driver.send('WebDriver:Navigate', {url});
    // Each command times out after 20 s: start the run, then poll for its result.
    await driver.send('WebDriver:ExecuteScript', {script: `window.__storeResult = undefined; ${RUN}.catch(e => ({error: String(e && e.stack || e)})).then(r => { window.__storeResult = JSON.stringify(r); }); return true;`, args: []});
    for (let i = 0; i < 1800 && result === undefined; i++) {
      const r = await driver.send('WebDriver:ExecuteScript', {script: 'return window.__storeResult ?? null;', args: []}), v = r && typeof r === 'object' && 'value' in r ? r.value : r;
      if (typeof v === 'string') result = JSON.parse(v); else await pause(1000);
    }
  } else {
    child = spawn(binary, ['--headless=new', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${profile}`, '--remote-debugging-pipe', 'about:blank'], {stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe']});
    child.stderr.on('data', () => {});
    driver = chromePipe(child);
    const {targetId} = await driver.send('Target.createTarget', {url});
    const session = (await driver.send('Target.attachToTarget', {targetId, flatten: true})).sessionId;
    for (let i = 0; i < 100; i++) { const r = await driver.send('Runtime.evaluate', {expression: 'typeof storeContract === "function"', returnByValue: true}, session).catch(() => null); if (r?.result?.value) break; await pause(100); }
    // Each pipe command times out after 20 s: start the run, then poll for its result.
    await driver.send('Runtime.evaluate', {expression: `globalThis.__storeResult = undefined; ${RUN}.catch(e => ({error: String(e && e.stack || e)})).then(r => { globalThis.__storeResult = JSON.stringify(r); }); true`, returnByValue: true}, session);
    for (let i = 0; i < 1800 && result === undefined; i++) {
      const r = await driver.send('Runtime.evaluate', {expression: 'globalThis.__storeResult ?? null', returnByValue: true}, session);
      if (r.result.value) result = JSON.parse(r.result.value); else await pause(1000);
    }
  }
} finally {
  try { if (firefox) await driver?.send('Marionette:Quit', {flags: ['eForceQuit']}); else await driver?.send('Browser.close'); } catch {}
  child?.kill(); server.close(); await pause(500);
  await rm(temporary, {recursive: true, force: true, maxRetries: 10, retryDelay: 200}).catch(() => {});
}
assert(result && !result.error, result?.error);
console.log((result.userAgent.match(/(Firefox|Chrome)\/[\d.]+/u)?.[0] ?? 'browser') + ': store contract passed');
for (const c of result.contract) console.log('  PASS ' + c);
if (result.bench) console.log(JSON.stringify(result.bench, null, 2));
if (OUT) await writeFile(OUT, JSON.stringify(result, null, 2));
