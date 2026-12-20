// Runs against the exact release ZIP in a disposable browser profile. No provider tab is opened.
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {openSession} from './live-guard/session.mjs';

const firefox = process.argv.includes('--firefox'), nativePrompt = process.argv.includes('--native-prompt');
assert.ok(process.env.HB_RUNTIME_PACKAGE, 'Set HB_RUNTIME_PACKAGE to the archived release candidate.');
const archive = resolve(process.env.HB_RUNTIME_PACKAGE), temp = await mkdtemp(join(tmpdir(), 'hcl-release-beta-'));
const stage = join(temp, 'stage'), account = '11111111-1111-4111-8111-111111111111';
let session;
try {
  execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath $env:BETA_TEST_ZIP -DestinationPath $env:BETA_TEST_STAGE'], {
    windowsHide: true, env: {...process.env, BETA_TEST_ZIP: archive, BETA_TEST_STAGE: stage}
  });
  const manifest = JSON.parse(await readFile(join(stage, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, '1.2.2');
  assert.deepEqual(manifest.optional_permissions, ['downloads']);
  session = await openSession({browser: firefox ? 'firefox' : 'chrome', profile: join(temp,'profile'), extension: stage, downloads: join(temp,'downloads'),
    headless: !nativePrompt, firefoxPrefs: { 'extensions.webextOptionalPermissionPrompts': nativePrompt }, args: nativePrompt ? ['--force-renderer-accessibility'] : []});
  const evaluate = (...args) => session.observerEval(...args);
  const request = (op, data = {}) => evaluate(`chrome.runtime.sendMessage(${JSON.stringify({type:'HCL_DL',op,...data})}).then(r=>{if(!r.ok)throw Error(r.error);return r.result;})`);
  const permission = () => evaluate('chrome.permissions.contains({permissions:["downloads"]})');
  async function wait(label, read) {
    for (let n=0; n<90; n++) {const result=await read();if(result)return result;await delay(100);}
    throw Error(`Timed out waiting for ${label}`);
  }
  const click = id => evaluate(`(document.getElementById(${JSON.stringify(id)}).click(),true)`);
  await wait('initial beta controls', () => evaluate('!!window.HumbleDownloadManager && !document.getElementById("dl-setup").hidden'));
  assert.equal((await request('state')).experimental, false);
  assert.equal(await evaluate('Object.hasOwn(await chrome.storage.local.get("hclDownloadsExperimental"),"hclDownloadsExperimental")'), false);
  assert.equal(await permission(), false);
  const managerUrl=await evaluate('location.href');
  for (const page of ['popup.html','options.html']) {
    const opened=await session.openPage(new URL(page,managerUrl).href);
    assert.equal(await wait(page + ' Download Manager link', () => session.pageEval(opened.session,'document.querySelector("a[href=\\"downloads.html\\"]")?.textContent.trim()')), 'Download Manager');
  }
  await click('dl-enable');
  await wait('explicit opt-in', async () => (await request('state')).experimental);
  assert.equal(await permission(), false);
  assert.equal((await request('state')).counts.queued, 0);
  console.log('PASS fresh installation starts opted out, links are discoverable, and enabling alone asks for no permission');

  // No permissions are granted through profile modifications. Chrome uses its native dialog in
  // a disposable visible window. Firefox can also run headless with its own test prompt preference.
  async function prompt(approve) {
    const installed = await evaluate(`(()=>{const b=document.createElement('button');b.type='button';b.id='fixture-permission';b.textContent='Request fixture permission';b.onclick=()=>chrome.permissions.request({permissions:['downloads']}).then(r=>b.dataset.result=String(r),e=>b.dataset.result=e.message);document.body.prepend(b);return true;})()`);
    assert.ok(installed);
    if (firefox) {
      const tab = (await session.driver.send('WebDriver:GetWindowHandle')).value;
      await session.driver.send('WebDriver:SwitchToWindow',{handle:tab,focus:true});
      const element = (await session.driver.send('WebDriver:FindElement',{using:'css selector',value:'#fixture-permission'})).value;
      await session.driver.send('WebDriver:ElementClick',{id:element['element-6066-11e4-a52e-4f735466cecf']});
    } else {
      const tab=(await session.targets()).filter(t=>t.url===managerUrl).at(-1);
      await session.driver.send('Target.activateTarget',{targetId:tab.targetId});
      await evaluate('(document.getElementById("fixture-permission").click(),true)',{userGesture:true});
    }
    if (nativePrompt && firefox) {
      await session.driver.send('Marionette:SetContext',{value:'chrome'});
      try {
        await wait('Firefox permission notification', async () => (await session.driver.send('WebDriver:ExecuteScript',{
          script: `const notification = document.getElementById('addon-webext-permissions-notification');
            const button = notification?.[${JSON.stringify(approve ? 'button' : 'secondaryButton')}];
            if (!notification || notification.hidden || !button?.getBoundingClientRect().width) return false;
            button.click();
            return true;`,
          args: []
        })).value);
      } finally {
        await session.driver.send('Marionette:SetContext',{value:'content'});
      }
    } else if (nativePrompt && !await evaluate('document.getElementById("fixture-permission").dataset.result')) {
      const action = approve ? 'Allow|Add' : 'Cancel|Deny|Don.t Allow';
      const script = `Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
        $pidUnderTest=[int]$env:BETA_BROWSER_PID
        $auto=[System.Windows.Automation.AutomationElement]
        $isButton=[System.Windows.Automation.PropertyCondition]::new($auto::ControlTypeProperty,[System.Windows.Automation.ControlType]::Button)
        $scope=[System.Windows.Automation.TreeScope]::Descendants
        for($i=0;$i -lt 30;$i++){
          $handle=(Get-Process -Id $pidUnderTest).MainWindowHandle
          if($handle){
            $window=$auto::FromHandle($handle)
            $buttons=@($window.FindAll($scope,$isButton) | Where-Object {$_.Current.ProcessId -eq $pidUnderTest -and !$_.Current.IsOffscreen -and $_.Current.Name -match ('^('+$env:BETA_PROMPT_ACTION+')$')})
            if($buttons.Count -eq 1){$pattern=$buttons[0].GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern); $pattern.Invoke(); exit 0}
          }
          Start-Sleep -Milliseconds 200
        }
        exit 2`;
      const dialog = spawnSync('powershell.exe',['-NoProfile','-Command',script],{windowsHide:true,timeout:13000,env:{...process.env,BETA_BROWSER_PID:String(session.child.pid),BETA_PROMPT_ACTION:action}});
      // Chrome may remember a prior grant after the extension removes it.
      if (dialog.status !== 0 && !await evaluate('document.getElementById("fixture-permission").dataset.result')) {
        throw Error('Could not identify the optional permission dialog in the disposable Chrome window.');
      }
    }
    const value = await wait('native permission decision', () => evaluate('document.getElementById("fixture-permission").dataset.result || null'));
    assert.equal(value, String(approve));
    assert.equal(await permission(), approve);
    await evaluate('(document.getElementById("fixture-permission").remove(),true)');
  }
  if (nativePrompt) { await prompt(false); console.log('PASS native permission refusal leaves permission ungranted and the manager opted in'); }
  if (firefox || nativePrompt) {
    await prompt(true);
    await wait('worker sees browser permission', async () => (await request('state')).permission);
  }

  await evaluate(`chrome.storage.local.set({humbleAccountId:${JSON.stringify(account)}}).then(()=>true)`);
  await request('command',{action:'pause-all',expectedAccount:account});
  const fixture = async op => evaluate(`(async()=>{
    const accountId=${JSON.stringify(account)}, db=await LibraryDownloadStore.indexedDB(indexedDB,'hcl-downloads-humble');
    const fileKey='humble:fixture:release', sessionId='beta-fixture', completedAt='2026-10-01T00:00:00Z';
    const file={fileKey,accountId,purchaseId:'purchase-beta',provider:'humble',itemId:'item-beta',expectedSize:120,itemTitle:'Fixture PDF',format:'pdf'};
    try {return await db.tx(['files','history','verifications','sessions','queue'],${JSON.stringify(op==='write'?'readwrite':'readonly')},async t=>{
      if(${op==='write'}){
        await t.put('files',file);
        await t.put('history',{accountId,fileKey,evidence:'browser-reported-complete',bytes:120,completedAt});
        await t.put('verifications',{accountId,fileKey,locationId:'fixture',state:'located',observedAt:completedAt});
        await t.put('sessions',{id:sessionId,accountId,createdAt:completedAt,status:'active',planned:1});
        await t.put('queue',{id:'beta-row',seq:1,accountId,fileKey,sessionId,state:'queued',file,target:'Fixtures/untouched.pdf'});
      }
      return [await t.get('files',[accountId,fileKey]),await t.get('history',[accountId,fileKey]),await t.get('verifications',[accountId,'fixture',fileKey])];
    });}finally{await db.close();}
  })()`);
  const before = await fixture('write');
  if (!firefox) {
    await session.stopBackground();
    assert.equal((await request('state')).experimental, true);
    assert.deepEqual(await fixture('read'), before);
    console.log('PASS explicit opt-in and saved records survive a background restart');
  }
  if (firefox || nativePrompt) {
    assert.equal(await evaluate('chrome.permissions.remove({permissions:["downloads"]})'),true);
    await wait('permission revocation holds unfinished work', async () => (await request('sessions')).some(s=>s.id==='beta-fixture'&&s.held?.reason==='permission-revoked'));
    await wait('worker sees browser permission revoked', async () => !await permission() && !(await request('state')).permission);
    await prompt(true);
    assert.ok((await request('sessions')).some(s=>s.id==='beta-fixture'&&s.status==='held'));
    console.log('PASS actual permission revoke and regrant preserve the hold for explicit recovery');
  }
  await click('dl-disable');
  await wait('beta is disabled and permission removed', async () => !(await request('state')).experimental && !await permission());
  assert.ok((await request('sessions')).some(s=>s.id==='beta-fixture'&&s.status==='held'));
  assert.deepEqual(await fixture('read'),before);
  assert.deepEqual((await request('state')).counts.queued,1);
  assert.ok(!(await session.tabUrls?.() ?? []).some(url=>url.includes('humblebundle.com')));
  console.log('PASS disabling preserves queued work, metadata, history and verification records');
} finally {
  await session?.close().catch(()=>{});
  assert.equal(dirname(resolve(temp)),resolve(tmpdir()));
  assert.ok(basename(temp).startsWith('hcl-release-beta-'));
  await rm(temp,{recursive:true,force:true,maxRetries:6,retryDelay:300});
}
