// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Galactic Hamster
// Bounded live validation of Firefox request classification: a dedicated Firefox profile with the
// verified Firefox validation package, a person signing in by hand, then a Library sync started by
// the extension under the independent limits until a small number of the extension's own requests
// have been attributed. No download may start and no signed link may be requested; any provider
// error status, a redirect to sign-in, a request to a download host or a signing request stops the
// run. Evidence keeps counts and paths only.
//
//   node tests/live-guard/firefox-classify-run.mjs <config.json>
// config: { profile, extension, downloads, control, evidence, stopFile, packageZip, packageSha256,
//           packageDigest, budget (automated requests of the classification phase), pauseAfter,
//           startFirefox (true only for the first launch) }
// The person signs in in the window; the phase starts when the sign-in tab reaches the Library (a
// signed-in profile is sent there at once) or when <control>/signed-in exists.
import {readFile, writeFile, mkdir} from 'node:fs/promises';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {homedir} from 'node:os';
import {setTimeout as pause} from 'node:timers/promises';
import {validatePolicy, createGuard} from './core.mjs';
import {openSession, enforce} from './session.mjs';

const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
const {profile, extension, downloads, control, evidence, stopFile} = config, budget = Number(config.budget ?? 12), pauseAfter = Number(config.pauseAfter ?? 8);
await mkdir(control, {recursive: true}); await mkdir(evidence, {recursive: true}); await mkdir(downloads, {recursive: true});
const log = m => { const line = new Date().toISOString() + ' ' + m; console.log(line); fs.appendFileSync(join(evidence, 'firefox-driver.log'), line + '\n'); };
const same = (a, b) => a.replace(/\\/gu, '/').toLowerCase() === b.replace(/\\/gu, '/').toLowerCase();

// ------------------------------------------------------------------ preflight
if (!/HB-validation-6/iu.test(profile) || !/firefox/iu.test(profile)) throw Error('Refusing: the profile must be the dedicated Firefox validation profile.');
if (same(downloads, join(homedir(), 'Downloads')) || !/HB-validation-6/iu.test(downloads)) throw Error('Refusing: the download directory must be the dedicated validation directory.');
if (!(budget > 0 && budget <= 30 && pauseAfter > 0 && pauseAfter < budget)) throw Error('Refusing: budget must be 1-30 and above pauseAfter.');
const zipHash = createHash('sha256').update(await readFile(config.packageZip)).digest('hex').toUpperCase();
if (zipHash !== config.packageSha256) throw Error('Package hash mismatch: ' + zipHash);
const list = (d, base = '') => fs.readdirSync(d, {withFileTypes: true}).flatMap(e => e.isDirectory() ? list(join(d, e.name), base + e.name + '/') : [base + e.name]);
const digest = createHash('sha256').update(list(extension).sort().map(f => f + '\0' + createHash('sha256').update(fs.readFileSync(join(extension, f))).digest('hex')).join('\n')).digest('hex');
if (digest !== config.packageDigest) throw Error('Extracted package differs from the verified package: ' + digest);
log('preflight: package ' + zipHash + ', extracted digest ok');

// ------------------------------------------------------------------ limits
const v = validatePolicy({maxStarts: 0, maxDistinctFiles: 0, maxTotalBytes: 0, maxFileBytes: 0, maxElapsedMs: 3 * 3600000, maxConcurrent: 0, maxRetriesPerFile: 0, maxRequestsPerMinute: 120, stallMs: 3600000,
  destinations: [downloads], files: [], providerHosts: ['www.humblebundle.com'], blockedHosts: ['humble.com'], countUnrelated: true, stopOnRestart: false,
  automated: {budget: 0, minSpacingMs: 900, maxInFlight: 1, maxServerErrors: 2, stopStatuses: [401, 403, 429, 503]}});
if (!v.ok) throw Error(v.errors.join(' '));
await writeFile(join(evidence, 'firefox-policy.json'), JSON.stringify(v.policy, null, 2));
const guard = createGuard(v.policy);
guard.phase('sign-in', 0);

const recordedPrefs = config.startFirefox === true ? null : await readFile(join(profile, 'user.js'), 'utf8');
const firefoxAttachPort = recordedPrefs === null ? null : Number(/^user_pref\("marionette\.port", (\d+)\);\r?$/mu.exec(recordedPrefs)?.[1]);
const session = await openSession({browser: 'firefox', profile, extension, downloads, headless: false, log, firefoxAttachPort});
log('browser open; add-on ' + session.extensionId);
// Paths only: purchase identifiers in Library routes are replaced.
const scrub = u => { try { return new URL(u).pathname.replace(/\/home\/library\/[^/?#]+/gu, '/home/library/:id'); } catch { return '?'; } };
const tally = {byPhase: {}}, phaseName = () => guard.summary().traffic?.phase ?? 'sign-in';
const onNet = n => {
  if (n.kind !== 'request') return;
  let host = '?'; try { host = new URL(n.url).hostname; } catch {}
  if (host !== 'www.humblebundle.com') return;
  const p = tally.byPhase[phaseName()] ??= {automated: {}, page: 0, hops: 0};
  if (n.automated) { const k = n.script + ' ' + scrub(n.url); p.automated[k] = (p.automated[k] ?? 0) + 1; } else p.page++;
  if (n.hop) p.hops++;
};
const libraryPage = url => /^https:\/\/www\.humblebundle\.com\/home\/library(?:[/?#]|$)/u.test(url);
if (!(await session.tabUrls()).some(libraryPage))
  await session.openPage('https://www.humblebundle.com/login?goto=%2Fhome%2Flibrary');
log('waiting for an authenticated Library tab');

let lastLook = null, stage = 'sign-in', library = null, startedAt = null, pausedAt = null, stopped = null;
const automatedCount = () => Object.values(tally.byPhase.classification?.automated ?? {}).reduce((a, b) => a + b, 0);
const panel = js => session.pageEval(library.session, `(() => { const p = document.querySelector('#hcl-library-sync'); if (!p) return null; ${js} })()`);
const summary = await enforce(session, guard, {destinations: [downloads], revoke: false, stopFile, traffic: true, log, onNet,
  onStop: async () => { stopped = guard.summary().violations.map(x => x.code).join(', ') || 'stop'; log('limits stopped the run: ' + stopped); },
  until: async ({stopped: s}) => {
    if (s) return true;
    // Signed in: a tab shows the Library (read without switching tabs, at most every 2 s).
    let atLibrary = false;
    if (stage === 'sign-in' && Date.now() - (lastLook ?? 0) > 2000) { lastLook = Date.now(); atLibrary = (await session.tabUrls().catch(() => [])).some(libraryPage); }
    if (stage === 'sign-in' && (atLibrary || fs.existsSync(join(control, 'signed-in')))) {
      stage = 'open'; guard.phase('classification', budget); log('classification phase: budget ' + budget);
      library = await session.findPage(libraryPage) ?? await session.openPage('https://www.humblebundle.com/home/library');
    }
    if (stage === 'open') {
      const ready = await panel(`const b = p.querySelector('[data-action="full"]'); return Boolean(b && !b.hidden);`).catch(() => null);
      if (ready) {
        await panel(`const c = p.querySelector('.hcl-sync-confirm input'); if (c && !c.checked) c.click(); p.querySelector('[data-action="full"]').click(); return true;`);
        stage = 'sync'; startedAt = Date.now(); log('Library sync started by the extension');
      }
    }
    if (stage === 'sync' && (automatedCount() >= pauseAfter || Date.now() - startedAt > 180000)) {
      await panel(`const b = p.querySelector('[data-action="pause"]'); if (b && !b.hidden) b.click(); return true;`).catch(() => null);
      stage = 'paused'; pausedAt = Date.now(); log('sync paused after ' + automatedCount() + ' attributed requests');
    }
    return stage === 'paused' && Date.now() - pausedAt > 8000;
  }});
const result = {at: new Date().toISOString(), stopped, budget, pauseAfter, attributed: automatedCount(), tally, guard: {starts: summary.starts, totalBytes: summary.totalBytes, violations: summary.violations, traffic: summary.traffic}};
await writeFile(join(evidence, 'firefox-classification.json'), JSON.stringify(result, null, 1));
log('result: ' + JSON.stringify({stopped, attributed: result.attributed, phases: summary.traffic?.phases}));
await session.detach();
process.exit(stopped ? 1 : 0);
