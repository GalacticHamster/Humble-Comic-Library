// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
// Live-provider download validation in a dedicated, visible Chrome profile.
//
//   node tests/downloads-live-chrome.mjs [--select ebook,comic,...] [--max-mb <per file>] [--inspect <n>] [--sync recent|full]
//
// This is a long-lived host. It opens the dedicated profile once and keeps the window, and the
// tester's Humble sign-in, open until told to quit. Each round of work is
// tests/downloads-live-round.mjs, imported afresh for every command, so test code can change
// without closing the browser. A failed round is reported and the host waits for the next.
//
// Commands go to audit-artifacts/download-management/live-chrome/control.json.
// Write {"id": <new value>, ...round fields}
// (see downloads-live-round.mjs), or {"id": <new value>, "quit": true} to close the browser.
//
// The profile is separate from every everyday browser profile; no browser session is copied and the
// script never reads cookies or credentials. The tester signs in to Humble in this window. Files go
// to "HB download validation" in the download folder, counted against the authorized live budget.
import {spawn} from 'node:child_process';
import {readFile, writeFile, mkdir, stat, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {setTimeout as pause} from 'node:timers/promises';
import {chromePipe} from './native-protocol.mjs';
import {buildValidationPackage, VALIDATION_FOLDER, validationOutput} from './downloads-live-package.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : fallback; };
const BASE = join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'HB-download-validation'), PROFILE = join(BASE, 'chrome-profile'), LEDGER = join(BASE, 'live-download-ledger.json');
const DOWNLOADS = arg('downloads', join(homedir(), 'Downloads')), FOLDER = join(DOWNLOADS, VALIDATION_FOLDER);
const BUDGET = 200 * 1024 * 1024;
const OUT = validationOutput(true), CONTROL = join(OUT, 'control.json');
const binary = process.env.CHROME_BIN ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const say = (...a) => console.log(`[live ${new Date().toTimeString().slice(0, 8)}]`, ...a);

// Everything in the validation folder counts against the budget, whatever the ledger says.
await mkdir(BASE, {recursive: true}); await mkdir(OUT, {recursive: true});
const ledger = await readFile(LEDGER, 'utf8').then(JSON.parse, () => ({bytes: 0, files: []}));
{
  let bytes = 0, count = 0;
  const walk = async dir => { for (const e of await readdir(dir, {withFileTypes: true}).catch(() => [])) { const f = join(dir, e.name); if (e.isDirectory()) await walk(f); else { bytes += (await stat(f).catch(() => ({size: 0}))).size; count++; } } };
  await walk(FOLDER);
  if (bytes > ledger.bytes) { ledger.files.push({at: new Date().toISOString(), note: 'validation folder holds more than recorded', bytes: bytes - ledger.bytes, files: count}); ledger.bytes = bytes; await writeFile(LEDGER, JSON.stringify(ledger, null, 2)); }
}
say(`live downloads so far: ${(ledger.bytes / 1048576).toFixed(1)} MiB of the ${BUDGET / 1048576} MiB budget`);

const build = () => buildValidationPackage({chrome: true});
const extension = await build();
await mkdir(join(PROFILE, 'Default'), {recursive: true});
const prefsFile = join(PROFILE, 'Default', 'Preferences'), prefs = await readFile(prefsFile, 'utf8').then(JSON.parse, () => ({}));
prefs.download = {...prefs.download, default_directory: DOWNLOADS, prompt_for_download: false, directory_upgrade: true};
prefs.session = {...prefs.session, restore_on_startup: 1};
// Chrome disables unpacked extensions at startup unless developer mode is on in the profile.
prefs.extensions = {...prefs.extensions, ui: {...prefs.extensions?.ui, developer_mode: true}};
await writeFile(prefsFile, JSON.stringify(prefs));

// The DevTools pipe, not a network port: nothing else on the machine can drive this signed-in window.
const child = spawn(binary, ['--no-first-run', '--no-default-browser-check', `--user-data-dir=${PROFILE}`, '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', 'about:blank'], {stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe']});
child.stderr.on('data', () => {});
let closed = false;
child.on('exit', () => { closed = true; say('the validation browser was closed'); process.exit(0); });
const driver = chromePipe(child);
const open = async url => { const {targetId} = await driver.send('Target.createTarget', {url}); return (await driver.send('Target.attachToTarget', {targetId, flatten: true})).sessionId; };
const evaluate = async (session, expression, userGesture = false) => {
  const r = await driver.send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true, userGesture}, session);
  if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value;
};

const ctx = {driver, open, evaluate, say, build, extension, OUT, LEDGER, BUDGET, FOLDER, state: {}, id: null, humble: null};
({id: ctx.id} = await driver.send('Extensions.loadUnpacked', {path: extension}));
ctx.humble = await open('https://www.humblebundle.com/home/library');
say('Chrome is open. Sign in to Humble in that window if asked; it stays open between rounds.');

const ROUND = join(process.cwd(), 'tests', 'downloads-live-round.mjs');
async function runRound(cmd) {
  say(`round ${cmd.id ?? 'start'}: ${JSON.stringify(cmd)}`);
  try {
    const {run} = await import(pathToFileURL(ROUND).href + '?v=' + Date.now());
    await run(ctx, cmd);
    say(`round ${cmd.id ?? 'start'} done`);
  } catch (error) {
    say(`round ${cmd.id ?? 'start'} stopped: ${error.message}`);
  }
}
const first = {select: (arg('select', '') ?? '').split(',').filter(Boolean), maxMb: Number(arg('max-mb', '20')), inspect: Number(arg('inspect', '6')), ...(arg('sync') ? {sync: arg('sync')} : {})};
// An existing control file's command is history, not a request.
let last = (await readFile(CONTROL, 'utf8').then(JSON.parse, () => null))?.id ?? null;
await runRound(first);
say('waiting for commands in ' + CONTROL);
while (!closed) {
  const c = await readFile(CONTROL, 'utf8').then(JSON.parse, () => null);
  if (c && c.id !== last) {
    last = c.id;
    if (c.quit) break;
    await runRound(c);
    say('waiting for commands');
  }
  await pause(2000);
}
say('closing the validation browser');
await driver.send('Browser.close').catch(() => {});
setTimeout(() => { child.kill(); process.exit(0); }, 1500);
