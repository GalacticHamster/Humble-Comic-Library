// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
// Browser side of the independent live-download limits (see core.mjs). Launches a dedicated
// profile with a development package, observes what the browser and the file system report, and
// carries out stops. Never reads the extension's own database or queue.
//
// Observers:
//   - native downloads: the browser's own download list (downloads.search, all downloads with the
//     starting extension), polled from an extension context every POLL ms;
//   - bytes on disk: the approved destinations, polled from Node (independent of the browser);
//   - provider requests: Chrome DevTools network events of every target; Firefox's privileged
//     http-on-modify-request observer;
//   - restarts: Chrome's extension service worker target going away; Firefox's add-on reload events.
// Stop: cancel every in-progress download this extension started (never others), remove the
// extension's optional downloads permission where the package allows it, and keep cancelling any
// later start until the session closes.
import {spawn, execFileSync} from 'node:child_process';
import {readdir, stat, mkdir, writeFile, readFile, access} from 'node:fs/promises';
import fs from 'node:fs';
import {join, resolve} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {chromePipe, firefoxMarionette, freePort} from '../native-protocol.mjs';

export const POLL = 250;
const firefoxBinary = () => {
  if (process.env.FIREFOX_BIN) return process.env.FIREFOX_BIN;
  if (fs.existsSync('C:/Program Files/Mozilla Firefox/firefox.exe')) return 'C:/Program Files/Mozilla Firefox/firefox.exe';
  try { const l = execFileSync('powershell.exe', ['-NoProfile', '-Command', '(Get-AppxPackage -Name Mozilla.Firefox).InstallLocation'], {windowsHide: true, encoding: 'utf8'}).trim(); if (l) return join(l, 'VFS/ProgramFiles/Firefox Package Root/firefox.exe'); } catch {}
  return null;
};
async function exists(p) { try { await access(p); return true; } catch { return false; } }

// Files (including partial files) under the approved destinations, with sizes.
export async function diskSnapshot(dirs) {
  const out = new Map();
  for (const dir of dirs) {
    let entries = []; try { entries = await readdir(dir, {recursive: true, withFileTypes: true}); } catch { continue; }
    for (const e of entries) if (e.isFile()) { const p = join(e.parentPath ?? e.path, e.name); try { out.set(p, (await stat(p)).size); } catch {} }
  }
  return out;
}

// browser: 'chrome' | 'firefox'. extension: an unpacked development package directory.
// downloads: the profile's download directory (must already be set as its default; verified here).
// args: extra browser arguments (synthetic runs map provider hosts to a local server).
// firefoxPrefs: extra Firefox preferences (synthetic runs route provider hosts through a local
// proxy); acceptInsecureCerts: accept insecure certificates (Firefox); trustCertificates: PEM
// certificates trusted in this (disposable) Firefox profile only, for a synthetic provider whose
// host Firefox treats strictly (HSTS preload).
export async function openSession({browser, profile, extension, downloads, headless = true, chromeBinary = 'C:/Program Files/Google/Chrome/Application/chrome.exe', log = () => {}, args = [], firefoxPrefs = {}, acceptInsecureCerts = false, trustCertificates = [], firefoxAttachPort = null, firefoxRefreshExtension = false}) {
  await mkdir(profile, {recursive: true}); await mkdir(downloads, {recursive: true});
  const s = {browser, events: [], restarts: 0, requests: [], net: []};
  if (browser === 'chrome') {
    const prefsPath = join(profile, 'Default', 'Preferences');
    if (!await exists(prefsPath)) { await mkdir(join(profile, 'Default'), {recursive: true}); await writeFile(prefsPath, JSON.stringify({download: {default_directory: downloads, prompt_for_download: false, directory_upgrade: true}})); }
    const prefs = JSON.parse(await readFile(prefsPath, 'utf8'));
    if (prefs.download?.default_directory !== downloads || prefs.download?.prompt_for_download !== false) throw Error('The profile must download to the approved directory without asking.');
    // A pipe, not a port: no debugging listener is reachable from the network.
    const child = spawn(chromeBinary, [...(headless ? ['--headless=new'] : []), '--no-first-run', '--no-default-browser-check', '--disable-background-networking', `--user-data-dir=${profile}`, '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', ...args, 'about:blank'], {windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe']});
    const driver = chromePipe(child); s.child = child; s.driver = driver;
    s.extensionId = (await driver.send('Extensions.loadUnpacked', {path: extension})).id;
    const swUrl = `chrome-extension://${s.extensionId}/`;
    let sw = null, lastWorker = null;
    // Each page is attached once; its network events are read from then on.
    const pages = new Map();
    const attachPage = targetId => {
      if (!pages.has(targetId)) pages.set(targetId, driver.send('Target.attachToTarget', {targetId, flatten: true}).then(async r => { await driver.send('Network.enable', {}, r.sessionId); return r.sessionId; }));
      return pages.get(targetId);
    };
    // Which script made a request: the first frame of this extension in the request's initiator
    // stack (a content script runs in the page but its frames carry the extension's URL), or this
    // extension's own pages and worker. Requests are recorded without query strings or headers.
    const extensionSessions = new Set(), open = new Map();
    const scriptOf = (initiator, sessionId, documentURL) => {
      for (let st = initiator?.stack; st; st = st.parent) for (const f of st.callFrames ?? []) if (f.url?.startsWith(swUrl)) return f.url.slice(swUrl.length).split(/[?#]/u)[0];
      if (extensionSessions.has(sessionId) || String(documentURL ?? '').startsWith(swUrl) || String(initiator?.url ?? '').startsWith(swUrl)) return '(extension page)';
      return null;
    };
    const header = (headers, name) => { for (const [k, v] of Object.entries(headers ?? {})) if (k.toLowerCase() === name) return v; return null; };
    const pathOf = url => { try { const u = new URL(url); return u.pathname; } catch { return ''; } };
    const locationPath = (headers, base) => { const l = header(headers, 'location'); if (!l) return null; try { return new URL(l, base).pathname; } catch { return null; } };
    s.initiators = {withStack: 0, withoutStack: 0};
    driver.on(e => {
      // The worker going away (destroyed, or detached because it stopped) is a background restart.
      if (e.method === 'Target.targetDestroyed' && e.params.targetId === lastWorker || sw && e.method === 'Target.detachedFromTarget' && e.params.sessionId === sw.session && !sw.detaching) {
        if (e.method === 'Target.targetDestroyed') lastWorker = null;
        sw = null; s.restarts++; s.events.push({type: 'restart', what: 'background'}); log('extension service worker went away');
      }
      if (e.method === 'Network.requestWillBeSent') {
        const p = e.params, key = e.sessionId + ':' + p.requestId;
        s.requests.push(p.request.url);
        if (p.redirectResponse) s.net.push({kind: 'response', id: key, url: open.get(key)?.url ?? p.request.url, status: p.redirectResponse.status, automated: open.get(key)?.automated ?? false, location: locationPath(p.redirectResponse.headers, p.request.url)});
        if (p.initiator?.stack) s.initiators.withStack++; else s.initiators.withoutStack++;
        const script = open.has(key) ? open.get(key).script : scriptOf(p.initiator, e.sessionId, p.documentURL), automated = script !== null;
        // A signed-link request: Humble's signing server action posted to a purchase detail route.
        const signing = p.request.method === 'POST' && header(p.request.headers, 'next-action') !== null && /^\/home\/library\/[^/]+\/?$/u.test(pathOf(p.request.url));
        open.set(key, {url: p.request.url, automated, script});
        s.net.push({kind: 'request', id: key, url: p.request.url, method: p.request.method, automated, script, hop: Boolean(p.redirectResponse), signing, at: p.timestamp * 1000});
      }
      if (e.method === 'Network.responseReceived') { const key = e.sessionId + ':' + e.params.requestId, o = open.get(key); s.net.push({kind: 'response', id: key, url: e.params.response.url, status: e.params.response.status, automated: o?.automated ?? false, location: locationPath(e.params.response.headers, e.params.response.url)}); }
      if (e.method === 'Network.loadingFinished' || e.method === 'Network.loadingFailed') { const key = e.sessionId + ':' + e.params.requestId; s.net.push({kind: 'done', id: key, failed: e.method === 'Network.loadingFailed'}); open.delete(key); }
      // Pages (a provider tab) are attached as they appear, to count their requests.
      if (e.method === 'Target.targetCreated' && e.params.targetInfo.type === 'page') attachPage(e.params.targetInfo.targetId).catch(() => {});
      // A worker that starts again after a restart is followed by its target, without attaching (an
      // attached debugger would keep it from stopping as it normally does).
      if (e.method === 'Target.targetCreated' && e.params.targetInfo.type === 'service_worker' && e.params.targetInfo.url.startsWith(swUrl) && e.params.targetInfo.targetId !== lastWorker) { lastWorker = e.params.targetInfo.targetId; s.events.push({type: 'worker-started'}); }
    });
    await driver.send('Target.setDiscoverTargets', {discover: true});
    const attachSw = async () => {
      for (let n = 0; n < 200; n++) {
        const t = (await driver.send('Target.getTargets')).targetInfos.find(x => x.type === 'service_worker' && x.url.startsWith(swUrl));
        if (t) { lastWorker = t.targetId; sw = {targetId: t.targetId, session: (await driver.send('Target.attachToTarget', {targetId: t.targetId, flatten: true})).sessionId}; extensionSessions.add(sw.session); await driver.send('Network.enable', {}, sw.session).catch(() => {}); return sw; }
        await pause(50);
      }
      throw Error('The extension service worker did not start.');
    };
    // The observer runs in an extension page of its own (only extension contexts see the browser's
    // list of extension downloads). It reads the browser's records, never the extension's own data,
    // and keeps working while the background worker is stopped or restarting.
    let observer;
    const openObserver = async () => {
      observer = await attachPage((await driver.send('Target.createTarget', {url: swUrl + 'downloads.html'})).targetId);
      extensionSessions.add(observer);
      for (let n = 0; n < 200; n++) {
        const r = await driver.send('Runtime.evaluate', {expression: 'document.readyState === "complete" && typeof chrome.runtime?.id === "string"', returnByValue: true}, observer).catch(() => null);
        if (r?.result?.value) return;
        await pause(50);
      }
      throw Error('Could not open the Chrome download manager.');
    };
    await openObserver();
    s.reloadExtension = async () => {
      const {id} = await driver.send('Extensions.loadUnpacked', {path: extension});
      if (id !== s.extensionId) throw Error('The reloaded Chrome add-on has a different identity.');
      await openObserver();
    };
    s.extensionEval = async expression => {
      const r = await driver.send('Runtime.evaluate', {expression: '(async () => (' + expression + '))()', awaitPromise: true, returnByValue: true}, observer);
      if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? 'evaluation failed');
      return r.result.value;
    };
    // For synthetic validation: stop the worker as the browser does when idle (an attached debugger
    // would keep it running, so detach first; the destroyed target is still observed).
    s.stopBackground = async () => {
      if (sw) { sw.detaching = true; await driver.send('Target.detachFromTarget', {sessionId: sw.session}).catch(() => {}); sw = null; }
      const page = await attachPage((await driver.send('Target.createTarget', {url: 'about:blank'})).targetId);
      await driver.send('ServiceWorker.enable', {}, page); await driver.send('ServiceWorker.stopAllWorkers', {}, page);
      for (let n = 0; n < 100; n++) { if (!(await driver.send('Target.getTargets')).targetInfos.some(x => x.type === 'service_worker' && x.url.startsWith(swUrl))) break; await pause(30); }
    };
    s.pageDownload = async url => { const page = await attachPage((await driver.send('Target.createTarget', {url: 'about:blank'})).targetId); await driver.send('Runtime.evaluate', {expression: `const a=document.createElement('a');a.href=${JSON.stringify(url)};a.download='';document.body.append(a);a.click();true`}, page); };
    // A tab whose requests are recorded from its first navigation: attached before it loads the URL.
    s.openPage = async url => { const targetId = (await driver.send('Target.createTarget', {url: 'about:blank'})).targetId, session = await attachPage(targetId); await driver.send('Page.navigate', {url}, session); return {targetId, session}; };
    s.pageSession = targetId => attachPage(targetId);
    s.targets = async () => (await driver.send('Target.getTargets')).targetInfos.map(t => ({targetId: t.targetId, type: t.type, url: t.url}));
    // Evaluates in a page's own context (for this extension's elements on a provider page).
    s.pageEval = async (session, expression, {userGesture = false} = {}) => {
      const r = await driver.send('Runtime.evaluate', {expression: '(async () => (' + expression + '))()', awaitPromise: true, returnByValue: true, userGesture}, session);
      if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? 'evaluation failed');
      return r.result.value;
    };
    s.observerEval = async (expression, {userGesture = false} = {}) => s.pageEval(observer, expression, {userGesture});
    s.close = async () => { try { await driver.send('Browser.close'); } catch {} child.kill(); };
    await attachSw();
  } else {
    const binary = firefoxBinary(); if (!binary) throw Error('Firefox not found.');
    const mport = firefoxAttachPort ?? await freePort();
    // Marionette listens on the loopback interface only.
    if (firefoxAttachPort !== null && (!Number.isInteger(mport) || mport <= 1024 || !/[/\\]HB-validation-6[/\\]firefox-profile$/iu.test(resolve(profile))))
      throw Error('Attachments require the dedicated Firefox validation profile and its existing Marionette port.');
    if (firefoxAttachPort !== null && !new RegExp(`^user_pref\\("marionette\\.port", ${mport}\\);$`, 'mu').test(await readFile(join(profile, 'user.js'), 'utf8')))
      throw Error('The Marionette port does not match the dedicated profile.');
    if (firefoxAttachPort === null) await writeFile(join(profile, 'user.js'), [['marionette.port', mport], ['browser.shell.checkDefaultBrowser', false], ['toolkit.telemetry.enabled', false], ['datareporting.healthreport.uploadEnabled', false], ['browser.download.folderList', 2],
      ['browser.download.dir', JSON.stringify(downloads)], ['browser.download.useDownloadDir', true], ['browser.download.always_ask_before_handling_new_types', false], ['browser.download.start_downloads_in_tmp_dir', false], ['extensions.webextOptionalPermissionPrompts', false], ...Object.entries(firefoxPrefs).map(([k, v]) => [k, JSON.stringify(v)])].map(([k, v]) => `user_pref("${k}", ${v});`).join('\n') + '\n');
    const child = firefoxAttachPort === null ? spawn(binary, [...(headless ? ['--headless'] : []), '--no-remote', '--profile', profile, '--marionette', '--remote-allow-system-access', ...args, 'about:blank'], {windowsHide: true, env: {...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1'}, stdio: ['ignore', 'pipe', 'pipe']}) : null;
    child?.on('error', () => {});
    const driver = await firefoxMarionette(mport); s.child = child; s.driver = driver;
    await driver.send('WebDriver:NewSession', {capabilities: {alwaysMatch: {browserName: 'firefox', ...(acceptInsecureCerts ? {acceptInsecureCerts: true} : {})}}});
    const value = r => r && typeof r === 'object' && 'value' in r ? r.value : r;
    const privileged = async (script, args = []) => { await driver.send('Marionette:SetContext', {value: 'chrome'}); try { return value(await driver.send('WebDriver:ExecuteScript', {script, args, newSandbox: false})); } finally { await driver.send('Marionette:SetContext', {value: 'content'}); } };
    const dir = await privileged('return Services.prefs.getStringPref("browser.download.dir");');
    if (firefoxAttachPort !== null) {
      const runningProfile = await privileged('return Services.dirsvc.get("ProfD", Ci.nsIFile).path;');
      if (resolve(runningProfile).toLowerCase() !== resolve(profile).toLowerCase()) {
        await driver.send('WebDriver:DeleteSession').catch(() => {});
        driver.close();
        throw Error('The running Firefox profile does not match the dedicated validation profile.');
      }
    }
    if (dir !== downloads) {
      if (firefoxAttachPort !== null) {
        await driver.send('WebDriver:DeleteSession').catch(() => {});
        driver.close();
      }
      throw Error('The profile must download to the approved directory.');
    }
    for (const pem of trustCertificates) await privileged('Cc["@mozilla.org/security/x509certdb;1"].getService(Ci.nsIX509CertDB).addCertFromBase64(arguments[0], "CTu,,"); return true;', [String(pem).replace(/-----[A-Z ]+-----|\s+/gu, '')]);
    const configuredId = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8')).browser_specific_settings.gecko.id;
    s.extensionId = firefoxAttachPort === null || firefoxRefreshExtension
      ? value(await driver.send('Addon:Install', {path: extension, temporary: true})) : configuredId;
    if (s.extensionId !== configuredId) throw Error('The Firefox add-on does not match the validation package.');
    // Every request, and (for classified traffic) which of the add-on's scripts opened it.
    // - Content scripts: Firefox gives a content script's fetch the page's own principal, so the load
    //   cannot tell it from the page's requests. A process script in every content process watches
    //   requests being opened and reads the JavaScript stack that opened them: the add-on file on
    //   that stack (a moz-extension:// frame), as Chrome's initiator stack shows it.
    // - Extension pages: the add-on's principal.
    // Attribution arrives asynchronously; a request waits for it up to ATTRIBUTION_WAIT_MS, and is
    // page traffic without one. A redirect is a new channel whose load records the redirect chain.
    const base = await privileged('return "moz-extension://" + WebExtensionPolicy.getByID(arguments[0]).mozExtensionHostname + "/";', [s.extensionId]);
    const processScript = `(() => { const base = ${JSON.stringify(base)};
      Services.obs.addObserver({observe(subject) { try { const ch = subject.QueryInterface(Ci.nsIHttpChannel); let script = null;
        for (let st = Components.stack, i = 0; st && i < 200; i++, st = st.caller) if (st.filename && st.filename.startsWith(base)) { script = st.filename.slice(base.length).split(/[?#]/u)[0]; break; }
        Services.cpmm.sendAsyncMessage('hb-guard-opened', {channel: String(ch.channelId), script}); } catch {} }}, 'http-on-opening-request'); })();`;
    await privileged(`const w = Services.wm.getMostRecentWindow(null); const addon = arguments[0];
      if (w.__hbGuard?.addon === addon && w.__hbGuard.pauseCapture) { w.__hbGuard.capture = true; return true; }
      const g = w.__hbGuard = {addon, capture: true, requests: [], net: [], opened: new Map(), resolved: new Map(), restarts: 0};
      Services.ppmm.addMessageListener('hb-guard-opened', m => { if (g.capture) g.opened.set(m.data.channel, m.data.script ?? null); });
      Services.ppmm.loadProcessScript('data:,' + encodeURIComponent(arguments[1]), true);
      const byPrincipal = ch => { const p = ch.loadInfo?.triggeringPrincipal; try { if (p && p.addonId === addon) return '(extension page)'; } catch {} return null; };
      const header = (ch, name) => { try { return ch.getRequestHeader(name); } catch { return null; } };
      const respHeader = (ch, name) => { try { return ch.getResponseHeader(name); } catch { return null; } };
      const ids = new Map();
      g.pauseCapture = () => { g.capture = false; g.requests.length = 0; g.net.length = 0; g.restarts = 0;
        ids.clear(); g.opened.clear(); g.resolved.clear(); g.waiting?.clear(); g.legOf?.clear(); };
      Services.obs.addObserver({observe(subject) { if (!g.capture) return; try { const ch = subject.QueryInterface(Ci.nsIHttpChannel), url = ch.URI.spec, id = 'ff:' + ch.channelId;
        g.requests.push(url); ids.set(String(ch.channelId), id);
        g.net.push({kind: 'request', id, channel: String(ch.channelId), url, method: ch.requestMethod, principalScript: byPrincipal(ch), hop: (ch.loadInfo?.redirectChain?.length ?? 0) > 0, nextAction: header(ch, 'next-action') !== null, at: Date.now()}); } catch {} }}, 'http-on-modify-request');
      const response = subject => { try { const ch = subject.QueryInterface(Ci.nsIHttpChannel), id = ids.get(String(ch.channelId)); if (!id) return;
        g.net.push({kind: 'response', id, url: ch.URI.spec, status: ch.responseStatus, location: respHeader(ch, 'location')}); } catch {} };
      Services.obs.addObserver({observe: response}, 'http-on-examine-response');
      Services.obs.addObserver({observe: response}, 'http-on-examine-cached-response');
      Services.obs.addObserver({observe(subject) { try { const key = String(subject.QueryInterface(Ci.nsIHttpChannel).channelId), id = ids.get(key); if (id) { ids.delete(key); g.net.push({kind: 'done', id}); } } catch {} }}, 'http-on-stop-request');
      const id = arguments[0], {AddonManager} = ChromeUtils.importESModule('resource://gre/modules/AddonManager.sys.mjs');
      AddonManager.addAddonListener({onDisabled(a) { if (g.capture && a.id === id) g.restarts++; }, onInstalled(a) { if (g.capture && a.id === id) g.restarts++; }});
      return true;`, [s.extensionId, processScript]);
    const page = await privileged('return WebExtensionPolicy.getByID(arguments[0]).getURL("downloads.html");', [s.extensionId]);
    if (firefoxAttachPort !== null) {
      const tab = value(await driver.send('WebDriver:NewWindow', {type: 'tab', focus:false})).handle;
      await driver.send('WebDriver:SwitchToWindow', {handle: tab, focus:false});
    }
    await driver.send('WebDriver:Navigate', {url: page});
    s.extensionEval = async expression => {
      const r = value(await driver.send('WebDriver:ExecuteAsyncScript', {script: `const done = arguments[arguments.length - 1]; Promise.resolve().then(async () => (${expression})).then(v => done({v}), e => done({e: String(e && e.message || e)}));`, args: [], newSandbox: false}));
      if (r?.e) throw Error(r.e); return r?.v;
    };
    // Events in order; a request still waiting for its attribution holds back the events after it.
    const ATTRIBUTION_WAIT_MS = 1500;
    // A service worker on the page intercepts a content script's request: the worker makes the
    // network request itself (page context, no extension script on its stack), and that network leg
    // may outlive the intercepted request (an aborted request's leg keeps loading). A page request
    // with the same method and URL within INTERCEPT_PAIR_MS of a waiting extension request is that
    // request's network leg: it is not counted again, its response is the extension request's, and
    // the extension request is finished only when both the intercepted request and its leg are. An
    // extension request still unfinished after INTERCEPT_CLOSE_MS is closed and logged.
    const INTERCEPT_PAIR_MS = 5000, INTERCEPT_CLOSE_MS = 20000;
    s.drainPrivileged = async () => privileged(`const g = Services.wm.getMostRecentWindow(null).__hbGuard, net = [], [WAIT, PAIR, CLOSE] = arguments;
      g.waiting ??= new Map(); g.legOf ??= new Map();
      while (g.net.length) {
        const e = g.net[0];
        if (e.kind === 'request') {
          const opened = g.opened.has(e.channel) ? g.opened.get(e.channel) : undefined;
          if (opened === undefined && e.principalScript === null && Date.now() - e.at < WAIT) break;
          const script = e.principalScript ?? opened ?? null; g.opened.delete(e.channel);
          const {channel, principalScript, ...rest} = e;
          if (script === null) {
            const leg = [...g.waiting.values()].find(w => w.method === e.method && w.url === e.url && e.at - w.at <= PAIR && !w.leg);
            if (leg) { leg.leg = e.id; g.legOf.set(e.id, leg.id); g.resolved.set(e.id, leg.script); net.push({kind: 'note', note: 'network leg of an intercepted extension request', id: leg.id, url: e.url}); g.net.shift(); continue; }
          }
          g.resolved.set(e.id, script);
          if (script !== null) g.waiting.set(e.id, {id: e.id, url: e.url, method: e.method, script, at: e.at});
          net.push({...rest, script, automated: script !== null});
        } else if (e.kind === 'response') {
          net.push({...e, id: g.legOf.get(e.id) ?? e.id, automated: (g.resolved.get(e.id) ?? null) !== null});
        } else {
          const owner = g.legOf.get(e.id), w = g.waiting.get(owner ?? e.id);
          if (owner) { if (w) { w.legDone = true; if (w.selfDone) { g.waiting.delete(owner); net.push({kind: 'done', id: owner, automated: true}); } } }
          else if (w) { w.selfDone = true; if (!w.leg || w.legDone) { g.waiting.delete(e.id); net.push({...e, automated: true}); } }
          else net.push({...e, automated: (g.resolved.get(e.id) ?? null) !== null});
        }
        g.net.shift();
      }
      for (const w of [...g.waiting.values()]) if (Date.now() - w.at > CLOSE) { g.waiting.delete(w.id); net.push({kind: 'note', note: 'extension request closed after ' + CLOSE + ' ms without completion', id: w.id, url: w.url}); net.push({kind: 'done', id: w.id, automated: true}); }
      const out = {requests: g.requests.splice(0), net, restarts: g.restarts}; g.restarts = 0; return out;`, [ATTRIBUTION_WAIT_MS, INTERCEPT_PAIR_MS, INTERCEPT_CLOSE_MS]);
    // Pages: a tab per page; scripts run in the page itself (its DOM, its fetch).
    let extensionWindow = await driver.send('WebDriver:GetWindowHandle').then(value);
    s.openPage = async url => {
      await driver.send('WebDriver:SwitchToWindow', {handle: extensionWindow, focus: false});
      const h = value(await driver.send('WebDriver:NewWindow', {type: 'tab'})).handle;
      await driver.send('WebDriver:SwitchToWindow', {handle: h});
      try { await driver.send('WebDriver:Navigate', {url}).catch(() => {}); }
      finally { await driver.send('WebDriver:SwitchToWindow', {handle: extensionWindow, focus: false}); }
      return {session: h};
    };
    s.pageEval = async (handle, expression) => { await driver.send('WebDriver:SwitchToWindow', {handle, focus: false}); try { const r = value(await driver.send('WebDriver:ExecuteAsyncScript', {script: `const done = arguments[arguments.length - 1]; Promise.resolve().then(async () => (${expression})).then(v => done({v}), e => done({e: String(e && e.message || e)}));`, args: [], newSandbox: false})); if (r?.e) throw Error(r.e); return r?.v; } finally { await driver.send('WebDriver:SwitchToWindow', {handle: extensionWindow, focus: false}); } };
    s.observerEval = expression => s.extensionEval(expression);
    // The address of every open tab, read without switching tabs (nothing visible happens).
    s.tabUrls = () => privileged('const w = Services.wm.getMostRecentWindow("navigator:browser"); return w ? w.gBrowser.tabs.map(t => t.linkedBrowser.currentURI.spec) : [];');
    s.findPage = async matches => {
      try {
        for (const handle of value(await driver.send('WebDriver:GetWindowHandles'))) {
          if (handle === extensionWindow) continue;
          await driver.send('WebDriver:SwitchToWindow', {handle, focus: false});
          if (matches(value(await driver.send('WebDriver:GetCurrentURL')))) return {session: handle};
        }
        return null;
      } finally { await driver.send('WebDriver:SwitchToWindow', {handle: extensionWindow, focus: false}); }
    };
    s.reloadPage = async handle => {
      await driver.send('WebDriver:SwitchToWindow', {handle, focus: false});
      try { await driver.send('WebDriver:Refresh'); }
      finally { await driver.send('WebDriver:SwitchToWindow', {handle: extensionWindow, focus: false}); }
    };
    s.stopBackground = async () => {
      await privileged('const id = arguments[0]; return (async () => { const {AddonManager} = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs"); const a = await AddonManager.getAddonByID(id); await a.reload(); return true; })();', [s.extensionId])
        .catch(e => { if (!/unloaded|browsing context has been discarded/iu.test(String(e))) throw e; });
      for (let n = 0; n < 50; n++) {
        await pause(200);
        try {
          const tabs = value(await driver.send('WebDriver:GetWindowHandles'));
          if (!tabs.length) continue;
          await driver.send('WebDriver:SwitchToWindow', {handle: tabs[0], focus: false});
          const url = await privileged('return WebExtensionPolicy.getByID(arguments[0])?.getURL("downloads.html") ?? null;', [s.extensionId]);
          if (!url) continue;
          const tab = value(await driver.send('WebDriver:NewWindow', {type: 'tab'})).handle;
          await driver.send('WebDriver:SwitchToWindow', {handle: tab, focus: false});
          await driver.send('WebDriver:Navigate', {url});
          const ready = value(await driver.send('WebDriver:ExecuteScript', {script: 'return typeof chrome?.downloads === "object";', args: []}));
          if (ready === true) { extensionWindow = tab; return; }
        } catch {}
      }
      throw Error('Could not reopen the Firefox download manager after reloading the add-on.');
    };
    s.pageDownload = async url => { await driver.send('WebDriver:NewWindow', {type: 'tab'}).catch(() => {}); };
    s.detach = async () => {
      await privileged('Services.wm.getMostRecentWindow("navigator:browser")?.__hbGuard?.pauseCapture?.();').catch(() => {});
      await driver.send('WebDriver:DeleteSession').catch(() => {});
      driver.close(); child?.stdout?.destroy(); child?.stderr?.destroy(); child?.unref();
    };
    s.close = child ? async () => { try { await driver.send('Marionette:Quit', {flags: ['eForceQuit']}); } catch {} child.kill(); } : s.detach;
  }
  return s;
}

// The browser's download list as this extension's context sees it: every download, with the
// starting extension. Only paths and sizes leave the browser; URLs are reduced to their path.
export const LIST = `(await chrome.downloads.search({})).map(d => ({ id: d.id, url: (() => { try { const u = new URL(d.url); return u.origin + u.pathname; } catch { return null; } })(), filename: d.filename, state: d.state, bytes: d.bytesReceived, total: d.totalBytes, paused: d.paused, error: d.error ?? null, owned: d.byExtensionId === chrome.runtime.id }))`;

// Runs the limits against a session until stop or until done() returns true. Returns the guard summary.
// traffic: count requests as automated or page traffic (guard.providerRequest) instead of all alike;
// onNet receives each classified network event (for a run's own accounting).
// drainAfterStopMs keeps the observers on after stop actions, so delayed attribution can
// reach the report without allowing the acquisition driver to take another step.
export async function enforce(session, guard, {destinations, revoke = true, stopFile = null, signal, until = async () => false, onStop = async () => {}, log = () => {}, traffic = false, onNet = () => {}, drainAfterStopMs = 0} = {}) {
  // Downloads the browser listed before the run began are not part of it: recorded, never counted.
  const seen = new Map(), baseline = await session.extensionEval(LIST).catch(() => []);
  for (const d of baseline) seen.set(d.id, d);
  // Files already in the destinations (an existing backup, earlier runs) count only by growth.
  const diskBefore = await diskSnapshot(destinations);
  let stopped = false, stoppedAt = 0, revocation = null;
  const stop = async reason => {
    if (stopped) return; stopped = true; stoppedAt = Date.now(); log('STOP: ' + reason);
    // 1. Cancel every in-progress download this extension started.
    await cancelOwned();
    // 2. No further starts: remove the optional downloads permission where the package allows it.
    if (revoke) revocation = await session.extensionEval(`chrome.permissions.remove({ permissions: ['downloads'] }).then(r => r ? 'removed' : 'not-removed', e => 'refused: ' + e.message)`).catch(e => 'unavailable: ' + e.message);
    log('permission: ' + revocation);
    await onStop();
  };
  const cancelOwned = async () => {
    const list = await session.extensionEval(LIST).catch(() => []);
    for (const d of list) if (d.owned && d.state === 'in_progress') await session.extensionEval(`chrome.downloads.cancel(${d.id}).then(() => true, () => false)`).catch(() => false);
  };
  for (;;) {
    // Native downloads, from the browser's list.
    const list = await session.extensionEval(LIST).catch(() => null);
    if (list) for (const d of list) {
      const known = seen.get(d.id);
      if (!known) { seen.set(d.id, d); guard.start({id: d.id, url: d.url, filename: d.filename ? d.filename.replace(/\\/gu, '/').split('/').at(-1) : (d.url ?? '').split('/').at(-1), path: d.filename || null, owned: d.owned}); if (stopped && d.owned && d.state === 'in_progress') await cancelOwned(); continue; }
      if (d.filename && d.filename !== known.filename) guard.destination(d.id, d.filename);
      guard.progress({id: d.id, bytes: d.bytes, totalBytes: d.total > 0 ? d.total : null, state: d.state === 'in_progress' ? (d.paused ? 'in_progress' : 'in_progress') : d.state});
      seen.set(d.id, d);
    }
    // Bytes on disk in the approved destinations, from the file system.
    const currentFiles = await diskSnapshot(destinations);
    guard.diskSnapshot([...currentFiles].map(([path, bytes]) => [path, Math.max(0, bytes - (diskBefore.get(path) ?? 0))]));
    // Provider requests and restarts.
    // With classified traffic (Chrome), each request is counted as automated (the extension's own) or
    // page traffic; otherwise every provider request counts.
    if (session.browser === 'chrome' && traffic) {
      session.requests.splice(0);
      for (const n of session.net.splice(0)) { if (n.kind === 'request') guard.providerRequest(n); else if (n.kind === 'response') guard.providerResponse(n); else guard.providerDone(n.id); onNet(n); }
      for (const e of session.events.splice(0)) if (e.type === 'restart') guard.restart(e.what); else log(e.type);
    } else if (session.browser === 'chrome') { session.net.splice(0); for (const url of session.requests.splice(0)) guard.request(url); for (const e of session.events.splice(0)) if (e.type === 'restart') guard.restart(e.what); }
    else if (traffic) {
      // Firefox, classified by the triggering principal (see openSession).
      const p = await session.drainPrivileged().catch(e => { log('request observer unavailable: ' + String(e.message ?? e).slice(0, 200)); return {requests: [], net: [], restarts: 0}; });
      const path = (u, base) => { try { return new URL(u, base).pathname; } catch { return null; } };
      for (const n of p.net) {
        // A signed-link request: Humble's signing server action posted to a purchase detail route.
        if (n.kind === 'request') { const x = {...n, signing: n.method === 'POST' && n.nextAction === true && /^\/home\/library\/[^/]+\/?$/u.test(path(n.url) ?? '')}; delete x.nextAction; guard.providerRequest(x); onNet(x); }
        else if (n.kind === 'response') { const x = {...n, location: n.location ? path(n.location, n.url) : null}; guard.providerResponse(x); onNet(x); }
        else if (n.kind === 'note') log(n.note + ': ' + (path(n.url) ?? '?'));
        else { guard.providerDone(n.id); onNet(n); }
      }
      if (p.restarts) guard.restart('add-on reloaded');
    }
    else { const p = await session.drainPrivileged().catch(e => { log('request observer unavailable: ' + String(e.message ?? e).slice(0, 200)); return {requests: [], restarts: 0}; }); if (p.requests.length) log('requests observed: ' + p.requests.length + ' (' + [...new Set(p.requests.map(u => { try { return new URL(u).host; } catch { return '?'; } }))].join(', ') + ')'); for (const url of p.requests) guard.request(url); if (p.restarts) guard.restart('add-on reloaded'); }
    const r = guard.tick();
    if (r.stop && !stopped) await stop(r.violations.map(v => v.code).join(', '));
    if (!stopped && (signal?.aborted || stopFile && await exists(stopFile))) {
      const reason = signal?.aborted ? 'controller disarmed' : 'emergency stop file';
      guard.emergency(reason); await stop(reason);
    }
    if (stopped) await cancelOwned();
    if ((!stopped || Date.now() - stoppedAt >= drainAfterStopMs) && await until({stopped, list})) break;
    await pause(POLL);
  }
  return {...guard.summary(), revocation, baseline: baseline.length};
}
