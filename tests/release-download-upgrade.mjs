// Release check: an installed same-identity upgrade from an archived HB release that already has the
// Download Manager. The previous release's own store holds download history, queue entries, held and
// finished groups, verification results, backup locations and preferences; after the upgrade, a
// restart and a second restart, every record and every saved setting is unchanged, the beta keeps its
// choice and no permission is granted. Disposable profile and synthetic data only; no provider tab.
//   UPGRADE_FROM_PACKAGE=<published zip> UPGRADE_TO_PACKAGE=<candidate zip> node tests/release-download-upgrade.mjs [--firefox]
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {openSession} from './live-guard/session.mjs';

const firefox = process.argv.includes('--firefox');
assert.ok(process.env.UPGRADE_FROM_PACKAGE && process.env.UPGRADE_TO_PACKAGE, 'Set UPGRADE_FROM_PACKAGE and UPGRADE_TO_PACKAGE to exact HB archives.');
const from = resolve(process.env.UPGRADE_FROM_PACKAGE), to = resolve(process.env.UPGRADE_TO_PACKAGE);
const digest = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const temp = await mkdtemp(join(tmpdir(), 'hcl-download-upgrade-')), stage = join(temp, 'stage'), account = '11111111-1111-4111-8111-111111111111';
const expand = archive => execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath $env:UP_ZIP -DestinationPath $env:UP_STAGE -Force'], {windowsHide: true, env: {...process.env, UP_ZIP: archive, UP_STAGE: stage}});
const pass = message => console.log(`PASS ${firefox ? 'Firefox' : 'Chrome'}: ${message}`);
let session;
try {
  const hashes = {from: await digest(from), to: await digest(to)};
  assert.notEqual(hashes.from, hashes.to);
  console.log(`Baseline ${from} SHA-256 ${hashes.from}; candidate ${to} SHA-256 ${hashes.to}`);
  expand(from);
  const oldVersion = JSON.parse(await readFile(join(stage, 'manifest.json'), 'utf8')).version;
  session = await openSession({browser: firefox ? 'firefox' : 'chrome', profile: join(temp, 'profile'), extension: stage, downloads: join(temp, 'downloads'), headless: true});
  // Firefox: the add-on is reloaded from its directory and the manager page opened in a new tab (the
  // session's own reload waits for the downloads namespace, which exists only with the permission).
  let firefoxTab = null;
  const value = r => r && typeof r === 'object' && 'value' in r ? r.value : r;
  const evaluate = async expression => {
    if (!firefoxTab) return session.observerEval(expression);
    await session.driver.send('WebDriver:SwitchToWindow', {handle: firefoxTab, focus: false});
    const r = value(await session.driver.send('WebDriver:ExecuteAsyncScript', {script: '(async()=>(' + expression + '))().then(v=>arguments[arguments.length-1]({v}),e=>arguments[arguments.length-1]({error:String(e?.message??e)}));', args: [], newSandbox: false}));
    if (r?.error) throw Error(r.error); return r?.v;
  };
  const chromeScript = async (script, args = []) => {
    await session.driver.send('Marionette:SetContext', {value: 'chrome'});
    try { return value(await session.driver.send('WebDriver:ExecuteAsyncScript', {script: 'const done=arguments[arguments.length-1];(async()=>{' + script + '})().then(done,e=>done({error:String(e)}));', args})); }
    finally { await session.driver.send('Marionette:SetContext', {value: 'content'}); }
  };
  const reload = async () => {
    if (!firefox) return session.reloadExtension();
    // Run from a plain tab: reloading the add-on closes its own pages.
    const blank = value(await session.driver.send('WebDriver:NewWindow', {type: 'tab'})).handle;
    await session.driver.send('WebDriver:SwitchToWindow', {handle: blank, focus: false});
    await chromeScript('const {AddonManager}=ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");const a=await AddonManager.getAddonByID(arguments[0]);await a.reload();return true;', [session.extensionId])
      .catch(e => { if (!/unloaded|discarded/iu.test(String(e))) throw e; });
    let url = null;
    for (let n = 0; n < 50 && !url; n++) { await delay(200); url = await chromeScript('return WebExtensionPolicy.getByID(arguments[0])?.getURL("downloads.html")??null;', [session.extensionId]); }
    firefoxTab = value(await session.driver.send('WebDriver:NewWindow', {type: 'tab'})).handle;
    await session.driver.send('WebDriver:SwitchToWindow', {handle: firefoxTab, focus: false});
    await session.driver.send('WebDriver:Navigate', {url});
  };
  const request = (op, data = {}) => evaluate(`chrome.runtime.sendMessage(${JSON.stringify({type: 'HCL_DL', op, ...data})}).then(r=>{if(!r.ok)throw Error(r.error);return r.result;})`);
  async function wait(label, read) { for (let n = 0; n < 150; n++) { const r = await read().catch(() => null); if (r) return r; await delay(100); } throw Error('Timed out waiting for ' + label); }
  await wait('the manager page', () => evaluate('!!window.HumbleDownloadManager && !!globalThis.LibraryDownloadStore'));

  // The previous release's own writers: the background's preference and location requests, and its
  // record store for the records a provider tab would produce.
  await evaluate(`chrome.storage.local.set({humbleAccountId:${JSON.stringify(account)},humbleProfileLabel:'Upgrade',hclDownloadsExperimental:true}).then(()=>true)`);
  await wait('the opt-in', async () => (await request('state')).experimental);
  await request('policy-set', {organization: {layout: 'type-bundle', root: 'Humble Library'}, formats: {preferences: {comic: ['cbz', 'pdf']}}, expectedAccount: account}).catch(e => console.log('policy-set: ' + e.message));
  const location = await request('backup-location-save', {label: 'Upgrade drive', rootName: 'Backup'});
  await evaluate(`(async()=>{
    const A=${JSON.stringify(account)}, db=await LibraryDownloadStore.indexedDB(indexedDB,'hcl-downloads-humble'), at='2026-11-01T00:00:00.000Z';
    const file=(n,purchaseId)=>({fileKey:'humble:upgrade-item-'+n+':f'+n,accountId:A,provider:'humble',purchaseId,purchaseTitle:'Upgrade bundle',itemId:'upgrade-item-'+n,itemTitle:'Upgrade title '+n,contentType:'book',format:'pdf',label:'PDF',fileName:'upgrade '+n+'.pdf',expectedSize:1000+n,checksums:{md5:String(n).padStart(32,'a')},supplemental:false,observedAt:at,firstListedAt:at,itemVerifiedAt:at,staleSince:null,providerRef:{purchaseId,itemId:'upgrade-item-'+n,platform:'ebook'}});
    const files=[1,2,3,4,5].map(n=>file(n,'upgrade-purchase'));
    try { await db.tx(['files','purchases','history','sessions','queue','checks','verifications','imports','folders'],'readwrite',async t=>{
      for(const f of files) await t.put('files',f);
      await t.put('purchases',{accountId:A,purchaseId:'upgrade-purchase',status:'complete',order:1,observedAt:at,items:files.map(f=>({itemId:f.itemId,resolution:'verified',files:1}))});
      for(const f of files.slice(0,2)) await t.put('history',{accountId:A,fileKey:f.fileKey,purchaseId:f.purchaseId,itemTitle:f.itemTitle,intendedPath:'Humble Library/Books/Upgrade bundle/'+f.fileName,intendedName:f.fileName,actualName:f.fileName,evidence:'browser-reported-complete',sizeCheck:'matches-expected',bytes:f.expectedSize,expectedSize:f.expectedSize,completedAt:at});
      await t.put('sessions',{id:'upgrade-finished',accountId:A,createdAt:at,status:'active',planned:2,initiations:2,label:'Finished group'});
      await t.put('sessions',{id:'upgrade-held',accountId:A,createdAt:'2026-11-02T00:00:00.000Z',status:'held',held:{reason:'held-by-request',at},planned:2,initiations:0,label:'Held group'});
      await t.put('queue',{id:'upgrade-done-1',accountId:A,sessionId:'upgrade-finished',seq:1,fileKey:files[0].fileKey,file:files[0],target:'Humble Library/Books/Upgrade bundle/upgrade 1.pdf',state:'completed',completedAt:at,updatedAt:at,signings:1,initiations:1,resumes:0,downloadId:null});
      await t.put('queue',{id:'upgrade-failed',accountId:A,sessionId:'upgrade-finished',seq:2,fileKey:files[2].fileKey,file:files[2],target:'Humble Library/Books/Upgrade bundle/upgrade 3.pdf',state:'failed',error:'server-forbidden',updatedAt:at,signings:3,initiations:3,resumes:0,downloadId:null});
      await t.put('queue',{id:'upgrade-paused',accountId:A,sessionId:'upgrade-held',seq:3,fileKey:files[3].fileKey,file:files[3],target:'Humble Library/Books/Upgrade bundle/upgrade 4.pdf',state:'paused',updatedAt:at,signings:0,initiations:0,resumes:0,downloadId:null});
      await t.put('checks',{id:'upgrade-check',accountId:A,locationId:${JSON.stringify(location.id)},startedAt:at,finishedAt:at,complete:true,coverage:{mode:'complete'}});
      await t.put('verifications',{accountId:A,locationId:${JSON.stringify(location.id)},fileKey:files[0].fileKey,checkId:'upgrade-check',state:'located',reason:'expected-path',relativePath:'Backup/Books/Upgrade bundle/upgrade 1.pdf',localSize:1001,localModified:1700000000000,size:'match',checksum:{algorithm:'md5',result:'match',expected:files[0].checksums.md5},method:'fresh',observedAt:at});
      await t.put('verifications',{accountId:A,locationId:${JSON.stringify(location.id)},fileKey:files[1].fileKey,checkId:'upgrade-check',state:'mismatch',reason:'checksum-differs',relativePath:'Backup/Books/Upgrade bundle/upgrade 2.pdf',localSize:1002,localModified:1700000000000,size:'match',checksum:{algorithm:'md5',result:'mismatch',expected:files[1].checksums.md5},method:'fresh',observedAt:at});
      await t.put('imports',{accountId:A,fileKey:files[4].fileKey,sourceId:'99999999-0000-4000-8000-000000000000',association:'same-account',record:{fileKey:files[4].fileKey,fileName:files[4].fileName,expectedSize:files[4].expectedSize,completion:{evidence:'browser-reported-complete',completedAt:at}},importedAt:at});
    }); } finally { await db.close(); }
    return true;
  })()`);
  const snapshot = async () => evaluate(`(async()=>{
    const db=await LibraryDownloadStore.indexedDB(indexedDB,'hcl-downloads-humble'), stores=Object.keys(LibraryDownloadStore.SCHEMA), out={};
    try { await db.tx(stores,'readonly',async t=>{ for(const s of stores) out[s]=await t.query(s,{}); }); } finally { await db.close(); }
    const local=await chrome.storage.local.get(null);
    return {stores:out,local,permission:await chrome.permissions.contains({permissions:['downloads']})};
  })()`);
  // The previous release settles its own reading of these records over a restart before the baseline.
  await reload(); await wait('the manager page', () => evaluate('!!window.HumbleDownloadManager')); await delay(1500);
  const before = await snapshot();
  const counts = s => Object.fromEntries(Object.entries(s.stores).map(([k, v]) => [k, v.length]));
  assert.equal(before.permission, false);
  assert.ok(before.stores.history.length === 2 && before.stores.queue.length === 3 && before.stores.verifications.length === 2 && before.stores.locations.length >= 1, JSON.stringify(counts(before)));
  pass(`baseline ${oldVersion} saved download records with its own store and requests: ${JSON.stringify(counts(before))}`);

  // The upgrade: the candidate's files replace the previous release's in place, keeping the identity.
  expand(to);
  const newVersion = JSON.parse(await readFile(join(stage, 'manifest.json'), 'utf8')).version;
  assert.notEqual(newVersion, oldVersion);
  for (const step of ['upgrade', 'restart']) {
    await reload(); await wait('the manager page', () => evaluate('!!window.HumbleDownloadManager')); await delay(1500);
    assert.equal(await evaluate('chrome.runtime.getManifest().version'), newVersion);
    const after = await snapshot();
    assert.deepEqual(after.stores, before.stores, step + ': every Download Manager record is unchanged');
    assert.deepEqual(after.local, before.local, step + ': saved settings, account and beta choice are unchanged');
    assert.equal(after.permission, false, step + ': the upgrade grants no permission');
    const state = await request('state');
    assert.equal(state.experimental, true); assert.equal(state.permission, false);
    const sessions = await request('sessions');
    assert.equal(sessions.find(s => s.id === 'upgrade-held')?.held?.reason, 'held-by-request', step + ': a held group stays held for its own reason');
    assert.equal(sessions.find(s => s.id === 'upgrade-finished')?.held ?? null, null, step + ': a finished group is not held');
    pass(`${step} to ${newVersion}: history, queue, groups, verification results, imported history, locations and preferences unchanged; beta choice kept; no permission`);
  }
  assert.equal(await digest(from), hashes.from); assert.equal(await digest(to), hashes.to);
  pass('the archives were not modified');
} finally {
  await session?.close().catch(() => {});
  assert.equal(dirname(resolve(temp)), resolve(tmpdir()));
  assert.ok(basename(temp).startsWith('hcl-download-upgrade-'));
  await rm(temp, {recursive: true, force: true, maxRetries: 6, retryDelay: 300});
}
