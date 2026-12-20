/* Synthetic provider transport; shipped collector, messaging, worker and storage. */
async function installedEntitlementChecks(disabled=false,phase) {
  const E=HumbleLibraryEntitlements,H=HumbleComicLibrary,checks=[],check=(v,label)=>{if(!v)throw Error(label);checks.push(label);};
  const store=(operation,...args)=>H.storageRequest(operation,...args);
  if(phase==='resume')return installedSyncResume({store,check,checks});
  if(disabled){
    let fetched=false,rejected=false;
    try{await E.collect({confirmed:true,store,fetcher:async()=>{fetched=true;throw Error('Must not fetch');}});}catch{rejected=true;}
    check(rejected&&!fetched&&!E.ENABLED,'withdrawn collector gate prevents acquisition');
    const result=await chrome.runtime.sendMessage({type:'HCL_STORE',operation:'entitlementBegin',args:[{confirmed:true,scope:{principalId:'a',userId:'b'}}]});
    check(!result.ok,'withdrawn collector: worker independently rejects entitlement writes');
    E.installPanel();check(!document.getElementById('hcl-library-sync'),'withdrawn collector exposes no controls');
    await LibraryBrowser.renderOptions();check(LibraryBrowser.getGroups().native.enabled===false&&!LibraryBrowser.getGroups().groups.some(g=>g.source==='native'),'withdrawn collector shows no native purchase groups');
    let runner=false;try{E.createSync({store,fetcher:async()=>{throw Error('Must not fetch');}});runner=true;}catch{}
    check(!runner,'withdrawn collector cannot create a sync runner');
    const sync=await chrome.runtime.sendMessage({type:'HCL_STORE',operation:'entitlementSync',args:[{id:'44444444-4444-4444-8444-444444444444',revision:1,status:'cancelled'}]});
    check(!sync.ok,'withdrawn collector: worker rejects sync checkpoint changes');return {checks};
  }
  check(E.ENABLED,'release package enables the collector');
  const account='11111111-1111-4111-8111-111111111111';
  const baseline={...H.LIBRARY_STATE_DEFAULTS,humbleProfileLabel:'Synthetic A',humbleAccountId:account,libraryItems:[{title:'Legacy book',kind:'book',source:'humble',purchaseKey:'legacy',providerItemId:'legacy:product:book',manualKind:'book'}],purchaseSummaries:[{purchaseKey:'legacy',itemCount:1}],mediaTypeOverrides:{'legacy:product:book':'book'},historicalLibraryItems:[{title:'Earlier book',kind:'book',source:'humble',purchaseKey:'earlier'}],historicalPurchaseSummaries:[{purchaseKey:'earlier',itemCount:1}]};
  await store('replace',baseline);
  const committedBaseline=await chrome.storage.local.get(H.LIBRARY_STATE_DEFAULTS);
  const row=n=>({id:'native-'+n,title:'Synthetic game '+n,type:'steam',userId:'hub-A',productEntitlementId:'parent-A'});
  const rows=Array.from({length:8},(_,n)=>row(n));let failPage=false,foreign=false,malformed=false,reads=0,liveShape=false,excludedShape=false,omitExclusion=false;
  const frames=components=>components.map((c,i)=>`${(i+1).toString(16)}:I${JSON.stringify([i+1,c.name==='UserLibrary'?['static/chunks/synthetic-library.js']:[],c.name])}`).join('\n')+'\n0:'+JSON.stringify(components.map((c,i)=>['$','$L'+(i+1).toString(16),null,c.props]))+'\n';
  const response=(body,status=200,type='text/x-component')=>({ok:status===200,status,headers:{get:()=>type},text:async()=>type==='text/x-component'&&status===200?'f0:X\nf0:{"ui":"synthetic stream"}\nf0:C\nf1:E{"digest":"synthetic unrelated UI error"}\n'+body:body});
  const htmlResponse=components=>response('<!doctype html><script>self.__next_f.push('+JSON.stringify([1,frames([...components,components[0]])])+')</script>',200,'text/html');
  const entitlement=r=>({...r,giftStatus:'unassigned',revoked:omitExclusion?undefined:excludedShape,expired:false,preOrdered:false,outOfStock:false,redeemable:true,directRedeem:liveShape?undefined:false,keyIntegrationId:liveShape?'synthetic-integration':null,unavailableBefore:null,unavailableAfter:liveShape?'2099-01-01T00:00:00.000Z':null,redeemedAt:liveShape?'2020-01-01T00:00:00.000Z':null,redemptionData:{keyFormatted:'SYNTHETIC_SECRET_NEVER_PERSIST'}});
  const fetcher=async(path,init={})=>{
    if(path==='/_next/static/chunks/synthetic-library.js')return response(`(0,r.createServerReference)("${'a'.repeat(40)}",r.callServer,void 0,r.findSourceMapURL,"filterUserLibrary")`,200,'text/javascript');
    if(path==='/home/library'&&init.method!=='POST')return htmlResponse([{name:'AuthProvider',props:{user:{id:'principal-A'}}},{name:'UserLibrary',props:{bundleItems:[{id:'group-A',productEntitlementId:'parent-A',userId:'hub-A',type:'bundle'}]}}]);
    if(path==='/home/library'&&init.method==='POST'){
      const page=Number(init.body.get('_1_page'));reads++;
      if(failPage&&page===2)return response('',503);
      return response('0:'+JSON.stringify({success:true,results:rows.slice((page-1)*Number(init.body.get('_1_limit')),page*Number(init.body.get('_1_limit'))).map(r=>({...r,userId:foreign?'foreign-hub':r.userId})),pagination:{page,totalPages:2,totalDocs:8}})+(malformed?'':'\n'));
    }
    if(path==='/home/library/parent-A')return htmlResponse([{name:'AuthProvider',props:{user:{id:'principal-A'}}},{name:'ProductKeysDownloads',props:{productEntitlementId:'parent-A',userLibraryItem:{id:'detail-A',preOrder:liveShape?undefined:false,entitlements:{redemptionGroups:[],downloads:rows.filter(r=>r.type==='download_drm_free').map(entitlement),keys:rows.filter(r=>r.type!=='download_drm_free').map(entitlement)}}}}]);
    throw Error('Unexpected fixture request');
  };
  const acquire=pageLimit=>E.collect({fetcher,store,confirmed:true,pageLimit});
  const first=await acquire(1);check(first.saved===5&&first.scan.coverage==='bounded','installed actual collector -> worker -> storage saves bounded native observations');
  failPage=true;const partial=await acquire(2);check(partial.saved===5&&partial.scan.coverage==='incomplete','installed later-page failure saves verified observations with incomplete coverage');
  failPage=false;reads=0;const complete=await acquire(2);let state=await chrome.storage.local.get(H.LIBRARY_STATE_DEFAULTS);
  check(reads===2&&state.libraryEntitlements.scopes[0].observations.length===8,'installed retry reads known pages and adds unresolved observations without duplicate upserts');
  await acquire(2);state=await chrome.storage.local.get(H.LIBRARY_STATE_DEFAULTS);check(state.libraryEntitlements.scopes[0].observations.length===8,'installed repeat acquisition keeps native identity stable');
  for(const name of ['libraryItems','purchaseSummaries','mediaTypeOverrides','historicalLibraryItems','historicalPurchaseSummaries'])check(JSON.stringify(state[name])===JSON.stringify(committedBaseline[name]),'installed preserves '+name);
  check(!JSON.stringify(state).includes('SYNTHETIC_SECRET'),'installed persistence excludes key values');
  check(state.libraryEntitlements.scopes[0].observations.every(r=>r.activationStatus==='unknown'),'installed key possession never becomes Steam activation');
  const backup=H.createLibraryBackup(state);await store('replace',H.restoreBackupState(backup));
  check((await chrome.storage.local.get('libraryEntitlements')).libraryEntitlements.scopes[0].observations.length===8,'installed backup/restore preserves separate observations');
  const original=JSON.stringify((await chrome.storage.local.get('libraryEntitlements')).libraryEntitlements);
  foreign=true;let refused=false;try{await acquire(2);}catch{refused=true;}foreign=false;
  check(refused&&JSON.stringify((await chrome.storage.local.get('libraryEntitlements')).libraryEntitlements)===original,'installed foreign-account response cannot change prior observations');
  const stale=await store('entitlementBegin',{confirmed:true,expectedAccountId:state.humbleAccountId,expectedProfileLabel:state.humbleProfileLabel,scope:{principalId:'principal-A',userId:'hub-A'}});await store('replace',state);
  try{await store('entitlementCommit',stale.token,{});throw Error('Unexpected stale commit');}catch(error){check(/superseded/.test(error.message),'installed restore invalidates pending collector commits');}
  const matching=E.matchingItems(state);check(matching.length===8&&matching.every(r=>r.entitlement==='third-party-key'&&!r.purchaseKey),'installed matching projection remains distinct from historical transactions');
  const feed=await E.projectForGL(state,'synthetic-salt');check(feed.records.every(r=>r.activationStatus==='unknown')&&feed.format==='humble-library-entitlement-observations','installed GL projection is distinguished and never a Steam ownership claim');
  check(complete.scan.historicalComplete===false&&complete.scan.reconciliationAuthority==='none','installed accessible traversal has no historical or deletion authority');
  liveShape=true;const liveResult=await acquire(2);const liveState=await chrome.storage.local.get(H.LIBRARY_STATE_DEFAULTS);
  check(liveResult.saved===8&&liveResult.scan.unresolvedItems===0,'installed live-shaped Steam records persist as observations without parser rejection');
  check(E.matchingItems(liveState).length===8&&liveState.libraryEntitlements.scopes[0].observations.every(r=>r.purchaseStatus==='purchased'&&r.activationStatus==='unknown'),'installed missing optional fields and redemption boundaries retain Purchased without Steam activation');
  const liveRestored=H.restoreBackupState(H.createLibraryBackup(liveState));check(liveRestored.libraryEntitlements.scopes[0].observations.every(r=>r.purchaseStatus==='purchased')&&JSON.stringify(liveRestored.mediaTypeOverrides)===JSON.stringify(committedBaseline.mediaTypeOverrides),'installed live-shaped backup retains Purchased status and historical corrections');
  excludedShape=true;await acquire(2);const excluded=await chrome.storage.local.get(H.LIBRARY_STATE_DEFAULTS);
  check(E.matchingItems(excluded).length===0&&E.purchaseViews(excluded).every(r=>r.status==='Revoked'),'installed explicit revocation excludes matching while retaining individual observations');
  omitExclusion=true;excludedShape=false;await acquire(2);check(E.matchingItems(await chrome.storage.local.get(H.LIBRARY_STATE_DEFAULTS)).length===0,'installed refresh cannot erase prior revocation by omitting its optional flag');
  omitExclusion=false;await acquire(2);check(E.matchingItems(await chrome.storage.local.get(H.LIBRARY_STATE_DEFAULTS)).length===8,'installed explicit revocation clearing restores Purchased without changing native identity');
  await store('replace',excluded);
  excludedShape=false;for(const r of rows)r.type='download_drm_free';await acquire(2);const generic=await chrome.storage.local.get(H.LIBRARY_STATE_DEFAULTS);
  check(E.purchaseViews(generic).filter(r=>r.status==='Purchased'&&r.mediaType==='unknown').length===8&&E.matchingItems(generic).length===0,'installed unknown-media DRM purchases remain visible and outside media-specific matching');
  const genericBackup=H.restoreBackupState(H.createLibraryBackup(generic));check(E.purchaseViews(genericBackup).length===16&&JSON.stringify(genericBackup.mediaTypeOverrides)===JSON.stringify(committedBaseline.mediaTypeOverrides),'installed backup preserves separate native namespaces, excluded copies and corrections');

  try{
    // Real panel, worker and storage with short (still floor-respecting) pacing.
    const transport=syncTransport(Array.from({length:8},(_,n)=>row(n)));
    const settings={pageSize:5,batchPages:1,requestSpacingMs:500,batchDelayMs:2000};
    const until=async(test,label,ms=20000)=>{const deadline=Date.now()+ms;while(!test()&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,25));check(test(),label);};
    const visibleControls=node=>[...node.querySelectorAll('.hcl-sync-confirm, .hcl-sync-account, .hcl-sync-progress, .hcl-import-actions > button')].filter(el=>!el.hidden).length;
    // An account not yet bound to a Humble Library: the first sync asks for confirmation once.
    await store('replace',{...state,libraryEntitlements:{version:1,scopes:[]}});
    E.installPanel({fetcher:transport.fetch,settings});const first=document.getElementById('hcl-library-sync'),firstStatus=first.querySelector('[role="status"]');
    check(first?.querySelector('.library-import-description > strong').textContent==='Humble Library'&&first.classList.contains('hcl-importer'),'installed release shows the Library sync as the Humble Library Extension importer section');
    check(/^Loading your saved sync/.test(firstStatus.textContent)&&visibleControls(first)===0,'installed first paint shows no account confirmation or sync controls before the saved state is read');
    await until(()=>/^Not synced in this browser yet/.test(firstStatus.textContent),'installed idle state loads');
    check(!first.querySelector('.hcl-sync-confirm').hidden&&first.querySelector('.hcl-sync-progress').hidden&&!first.querySelector('[data-action="full"]').hidden,'installed unbound idle state: not synced yet, confirmation asked once, no progress row');
    check(/my saved account “Synthetic A”\./.test(first.querySelector('label').textContent),'installed panel names the saved account before syncing');
    first.querySelector('[data-action="full"]').click();
    check(/Confirm/.test(firstStatus.textContent)&&transport.requests()===0,'installed panel refuses an unconfirmed account without reading');
    first.remove();
    // The bound account (this fixture's acquisitions): never shows the first-sync confirmation, even while loading.
    await store('replace',state);
    E.installPanel({fetcher:transport.fetch,settings});const panel=document.getElementById('hcl-library-sync');
    const button=action=>panel.querySelector('[data-action="'+action+'"]'),status=panel.querySelector('[role="status"]');
    let flashed=!panel.querySelector('.hcl-sync-confirm').hidden;const watchFirst=new MutationObserver(()=>{if(!panel.querySelector('.hcl-sync-confirm').hidden)flashed=true;});watchFirst.observe(panel,{subtree:true,attributes:true,childList:true,characterData:true});
    await until(()=>!panel.querySelector('.hcl-sync-account').hidden&&!button('full').hidden,'installed bound idle state loads');watchFirst.disconnect();
    check(!flashed&&/^Not synced in this browser yet/.test(status.textContent),'installed bound account loads straight into its own state without the first-sync confirmation');
    button('full').click();
    await until(()=>!button('pause').hidden&&/Syncing/.test(status.textContent),'installed panel shows a running sync with Pause available');
    button('pause').click();
    await until(()=>!button('resume').hidden&&/^Paused/.test(status.textContent),'installed Pause stops after the current page and offers Resume');
    check([...panel.querySelectorAll('.hcl-sync-facts li')].some(li=>/Pages read: 1 of 2/.test(li.textContent)),'installed panel reports pages processed against the reported total');
    button('resume').click();
    await until(()=>/^Finished: read all 2 pages/.test(status.textContent),'installed Resume completes the accessible range from the checkpoint');
    check(/not proof of your complete purchase history/.test(status.textContent),'installed completion does not claim complete purchase history');
    check([...panel.querySelectorAll('.hcl-sync-facts li')].some(li=>/0 new, 8 already saved/.test(li.textContent)),'installed panel separates new and refreshed observations');
    const scan=panel.querySelector('details.hcl-sync-details');
    check(!scan.open&&[...scan.querySelectorAll('li')].some(li=>/Coverage: every page Humble currently shows was read/.test(li.textContent))&&/Pages 2 of 2/.test(panel.querySelector('.hcl-sync-progress').textContent),'installed details stay in a collapsed Scan details section; the progress row summarizes');
    const beforeRevisit=JSON.stringify(await chrome.storage.local.get(H.LIBRARY_STATE_DEFAULTS));
    const target=window.wrappedJSObject??window;target.dispatchEvent(new target.PageTransitionEvent('pageshow',{persisted:true}));
    await until(()=>/^Ready to check for new purchases/.test(status.textContent),'back/forward cache restoration resets completed presentation');
    check(panel.querySelector('.hcl-sync-progress').hidden&&JSON.stringify(await chrome.storage.local.get(H.LIBRARY_STATE_DEFAULTS))===beforeRevisit,'back/forward restoration clears completed progress without changing any library, checkpoint or diagnostic data');
    // Layout: an in-flow section before the page's main content, never a fixed overlay.
    const style=document.createElement('style');style.textContent=await (await fetch(chrome.runtime.getURL('content.css'))).text();document.head.append(style);
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    const cs=getComputedStyle(panel);
    check(cs.position==='static'&&document.body.firstElementChild===panel&&panel.getBoundingClientRect().width<=document.documentElement.clientWidth,'installed section is first in the document, in the page flow, like the importer, and fits the width');
    style.remove();
    // An account already bound to its Humble Library syncs without confirming again; the worker still checks it.
    panel.remove();E.installPanel({fetcher:transport.fetch,settings:{pageSize:5,batchPages:1,requestSpacingMs:500,batchDelayMs:2000}});const bound=document.getElementById('hcl-library-sync'),bstatus=bound.querySelector('[role="status"]');
    // Record every state the bound section shows while loading: it must never offer the first-sync confirmation.
    let confirmShown=false;const watch=new MutationObserver(()=>{if(!bound.querySelector('.hcl-sync-confirm').hidden)confirmShown=true;});watch.observe(bound,{subtree:true,attributes:true,childList:true,characterData:true});confirmShown||=!bound.querySelector('.hcl-sync-confirm').hidden;
    await until(()=>!bound.querySelector('.hcl-sync-account').hidden,'installed bound account shows its saved name');watch.disconnect();
    check(!confirmShown,'installed bound account never flashes the first-sync confirmation while loading');
    check(/^Ready to check for new purchases/.test(bstatus.textContent)&&bound.querySelector('.hcl-sync-progress').hidden,'revisiting a completed sync returns to idle without clearing its checkpoint');
    check(bound.querySelector('.hcl-sync-confirm').hidden&&/Saved account: “Synthetic A”/.test(bound.querySelector('.hcl-sync-account').textContent),'installed bound account is not asked to confirm again');
    bound.querySelector('[data-action="refresh"]').click();
    await until(()=>/^Checked your most recent Library/.test(bstatus.textContent),'installed recent-purchase check runs for a bound account without the checkbox');
    bound.remove();
    // State matrix from stored checkpoints: incomplete and stopped (failed) render plainly; details hold the reasons.
    const stateOf=async patch=>{const now=await chrome.storage.local.get(H.LIBRARY_STATE_DEFAULTS),e=structuredClone(now.libraryEntitlements);Object.assign(e.scopes[0].sync,patch);await store('replace',{...now,libraryEntitlements:e});E.installPanel({fetcher:transport.fetch});const node=document.getElementById('hcl-library-sync');await new Promise(r=>setTimeout(r,300));const out={status:node.querySelector('[role="status"]').textContent,note:node.querySelector('.hcl-sync-note').textContent,buttons:[...node.querySelectorAll('.hcl-import-actions button')].filter(b=>!b.hidden).map(b=>b.dataset.action)};node.remove();return out;};
    const done=(await chrome.storage.local.get(H.LIBRARY_STATE_DEFAULTS)).libraryEntitlements.scopes[0].sync;
    const incomplete=await stateOf({mode:'full',status:'completed',reason:null,coverage:'incomplete',uncertainty:['items-missed'],targetPages:done.reportedPages,nextPage:done.reportedPages+1});
    check(/^Ready to check for new purchases/.test(incomplete.status)&&/coverage warnings/.test(incomplete.status)&&/observed item count did not reconcile/.test(incomplete.note)&&incomplete.buttons.includes('full'),'revisited completed state is idle, with specific count discrepancies retained in Scan details rather than claiming missing purchases');
    const failed=await stateOf({mode:'full',status:'stopped',reason:'signed-out',coverage:'incomplete',uncertainty:[],targetPages:2,nextPage:2});
    check(/signed out/.test(failed.status)&&failed.buttons.includes('resume')&&failed.buttons.includes('cancel'),'installed stopped (signed-out) state explains recovery and offers Resume or Cancel');
  }finally{document.getElementById('hcl-library-sync')?.remove();await store('replace',state);}
  await installedSyncChecks({store,state,baseline:committedBaseline,row,check});
  return {checks};
}

// Synthetic Library transport shared by both phases (the resume phase runs after reload/restart).
function syncTransport(rows,{title=null,orders=null}={}){
  let requests=0,failNext=null,hang=null,signedOut=false;const paths=[];
  const frames=components=>components.map((c,i)=>`${(i+1).toString(16)}:I${JSON.stringify([i+1,c.name==='UserLibrary'?['static/chunks/synthetic-library.js']:[],c.name])}`).join('\n')+'\n0:'+JSON.stringify(components.map((c,i)=>['$','$L'+(i+1).toString(16),null,c.props]))+'\n';
  const response=(body,status=200,type='text/x-component')=>({ok:status===200,status,type:'basic',headers:{get:name=>name==='content-type'?type:null},text:async()=>body});
  const html=components=>response('<!doctype html><script>self.__next_f.push('+JSON.stringify([1,frames(components)])+')</script>',200,'text/html');
  const auth={name:'AuthProvider',props:{user:{id:'principal-A'}}};
  const child=r=>({...r,giftStatus:'unassigned',expired:false,preOrdered:false,outOfStock:false,redeemable:true,directRedeem:false,keyIntegrationId:null,unavailableBefore:null,unavailableAfter:null,redeemedAt:r.redeemedAt??null,redemptionData:{keyFormatted:'SYNTHETIC_SECRET_NEVER_PERSIST'}});
  const fetch=async(path,init={})=>{
    requests++;paths.push(path);
    if(hang&&hang(path,init))return new Promise(()=>{});
    if(failNext&&failNext(path,init)){const r=failNext.response;failNext=null;if(r==='network')throw TypeError('Synthetic network failure');return r;}
    if(path==='/_next/static/chunks/synthetic-library.js')return response(`(0,r.createServerReference)("${'a'.repeat(40)}",r.callServer,void 0,r.findSourceMapURL,"filterUserLibrary")`,200,'text/javascript');
    if(path==='/home/library'&&init.method!=='POST')return html([auth,{name:'UserLibrary',props:{bundleItems:[...new Set(['parent-A',...rows.map(r=>r.productEntitlementId)])].map((parent,i)=>({id:'group-'+i,productEntitlementId:parent,userId:'hub-A',type:'bundle'}))}}]);
    if(path==='/home/library'&&init.method==='POST'){const page=Number(init.body.get('_1_page'));return response('0:'+JSON.stringify({success:true,results:rows.slice((page-1)*Number(init.body.get('_1_limit')),page*Number(init.body.get('_1_limit'))),pagination:{page,totalPages:Math.max(1,Math.ceil(rows.length/Number(init.body.get('_1_limit')))),totalDocs:rows.length}})+'\n');}
    if(path.startsWith('/home/library/parent-')){const parent=decodeURIComponent(path.split('/').pop());return html([auth,{name:'ProductKeysDownloads',props:{productEntitlementId:parent,userLibraryItem:{id:'detail-'+parent,preOrder:false,...(title?{title}:{}),entitlements:{redemptionGroups:[],downloads:[],keys:rows.filter(r=>r.productEntitlementId===parent).map(child)}}}}]);}
    if(orders&&path.startsWith('/home/purchases?page=')){
      // As on Humble: an RSC GET without the _rsc cache key is redirected to the same URL with the key added.
      if(init.redirect!=='follow')return {ok:false,status:0,type:'opaqueredirect',redirected:false,url:'',headers:{get:()=>null},text:async()=>''};
      const page=Number(path.split('=').pop()),body=signedOut?frames([{name:'AuthProvider',props:{user:null}},{name:'StepUpRedirect',props:{}}]):frames([auth,{name:'OrderHistory',props:{data:{results:page===1?orders:[],pagination:{page,totalPages:2,totalDocs:orders.length}}}}]);
      return {...response(body),redirected:true,url:'https://www.humblebundle.com'+path+'&_rsc=synthetic'};
    }
    throw Error('Unexpected fixture request');
  };
  return {fetch,requests:()=>requests,paths:()=>[...paths],signOut(){signedOut=true;},fail(test,response){failNext=Object.assign(test,{response});},hang(test){hang=test;}};
}
// Drives the real Options page: 2,345 synthetic native entitlements under one parent whose IDs are not UUIDs.
async function installedBrowserChecks({check,store}){
  const before=JSON.stringify(await chrome.storage.local.get(null));
  const fire=(el,type)=>el.dispatchEvent(new Event(type,{bubbles:true}));
  // Group contents render from the details element's toggle event, which browsers dispatch as a separate
  // task: wait for that event (bounded, so a missing render fails the check instead of hanging).
  const expand=details=>new Promise(resolve=>{const limit=setTimeout(resolve,10000);details.addEventListener('toggle',()=>{clearTimeout(limit);resolve();},{once:true});details.open=true;});
  await LibraryBrowser.renderOptions();
  const groupsRadio=document.getElementById('library-view-groups');groupsRadio.checked=true;fire(groupsRadio,'change');
  let rows=[...document.querySelectorAll('#library-preview > li.library-group')];
  const native=rows.find(r=>/Native Library/.test(r.textContent)),legacy=rows.find(r=>/Historical import/.test(r.textContent));
  check(rows.length===2&&native&&legacy&&/2345 titles/.test(native.textContent)&&/name appears after the next full sync/.test(native.textContent),'installed Bundles & Orders view lists the native purchase and the historical order separately');
  check([...document.querySelectorAll('.library-title-only')].every(l=>l.hidden)&&[...document.querySelectorAll('.library-group-only')].every(l=>!l.hidden)&&document.getElementById('library-search-scope').value==='both','installed view switch shows that view\'s filters and search scope');
  check(!native.querySelector('.library-group-contents'),'installed group contents are not rendered until expanded');
  const details=native.querySelector('details');await expand(details);
  const contents=details.querySelectorAll('.library-group-contents > li'),more=details.querySelector('.library-group-more');
  check(contents.length===100&&more&&!more.hidden&&!details.querySelector('.library-open-humble')&&/No verified Humble page/.test(details.textContent)&&/Activation unknown/.test(contents[0].textContent),'installed expanded group renders in batches and offers no unverified Humble link');
  more.click();check(details.querySelectorAll('.library-group-contents > li').length===200,'installed group shows more titles on request');
  const search=document.getElementById('library-search');search.value='Synthetic game 1042';fire(search,'input');
  rows=[...document.querySelectorAll('#library-preview > li.library-group')];
  check(rows.length===1&&/1 matching title/.test(rows[0].textContent),'installed contained-title search reports matching titles');
  await expand(rows[0].querySelector('details'));
  check(/^Match: Synthetic game 1042$/.test(rows[0].querySelector('.library-group-contents > li .library-provenance-primary').textContent),'installed matching titles are listed first and marked');
  search.value='';fire(search,'input');
  const titlesRadio=document.getElementById('library-view-titles');titlesRadio.checked=true;fire(titlesRadio,'change');
  check(document.getElementById('library-search-label').textContent==='Find titles'&&[...document.querySelectorAll('.library-group-only')].every(l=>l.hidden),'installed Titles view returns with its own controls');
  check(JSON.stringify(await chrome.storage.local.get(null))===before,'installed browsing writes nothing to storage');

  // Grouped vs separate sources: name the synthetic parent and add a matching historical order.
  const H=HumbleComicLibrary,prior=await chrome.storage.local.get(H.LIBRARY_STATE_DEFAULTS),entitlements=structuredClone(prior.libraryEntitlements);
  for(const o of entitlements.scopes[0].observations)o.parentTitle='Synthetic Bundle';
  const order=Array.from({length:12},(_,n)=>({title:'Synthetic game '+(1000+n),kind:'game',source:'humble',purchaseKey:'synthorder',sourceBundle:'Synthetic Bundle',purchasedAt:'2024-03-01T12:00:00.000Z'}));
  await store('replace',{...prior,libraryItems:[...prior.libraryItems,...order],libraryEntitlements:entitlements});
  const scenario=JSON.stringify(await chrome.storage.local.get(null));
  await LibraryBrowser.renderOptions();groupsRadio.checked=true;fire(groupsRadio,'change');
  const summaries=()=>[...document.querySelectorAll('#library-preview > li.library-group summary')].map(s=>s.textContent);
  check(summaries().some(t=>/^Synthetic Bundle — Bundle · 2345 titles · Purchased 2024-03-01 · Historical \+ Native · Likely match$/.test(t))&&summaries().length===2&&/1 purchase combined/.test(document.getElementById('preview-note').textContent),'installed Grouped view combines a likely historical/native match into one purchase');
  const mode=document.getElementById('library-group-mode');mode.value='separate';fire(mode,'change');
  check(summaries().length===3&&summaries().filter(t=>t.startsWith('Synthetic Bundle — ')).length===2,'installed Separate sources shows the historical and native records independently');
  mode.value='grouped';fire(mode,'change');titlesRadio.checked=true;fire(titlesRadio,'change');
  // The scenario's replace lets the companion coordinator update its own keys; purchase data must not change.
  const protectedKeys=['libraryItems','purchaseSummaries','historicalLibraryItems','historicalPurchaseSummaries','keyReminders','keyReminderScan','mediaTypeOverrides','rejectedPurchaseItems','lastImport','libraryEntitlements','humbleAccountId','humbleProfileLabel','profileArchives','customCollectionMappings','wishlistItems'];
  const afterScenario=await chrome.storage.local.get(null),scenarioState=JSON.parse(scenario),changedKeys=protectedKeys.filter(k=>JSON.stringify(afterScenario[k])!==JSON.stringify(scenarioState[k]));
  check(!changedKeys.length,'installed grouping and source switching leave purchases, history, entitlements and accounts unchanged'+(changedKeys.length?': '+changedKeys.join(','):''));
  await store('replace',prior);await LibraryBrowser.renderOptions();
}
async function installedSyncChecks({store,state,baseline,row,check}){
  const E=HumbleLibraryEntitlements,H=HumbleComicLibrary,fast={sleep:async()=>{}},context=await store('entitlementContext');
  const legacy=['libraryItems','purchaseSummaries','mediaTypeOverrides','historicalLibraryItems','historicalPurchaseSummaries'];
  const unchanged=async label=>{const now=await chrome.storage.local.get(H.LIBRARY_STATE_DEFAULTS);check(legacy.every(k=>JSON.stringify(now[k])===JSON.stringify(baseline[k])),label);};
  const current=async()=>E.syncView(await chrome.storage.local.get(H.LIBRARY_STATE_DEFAULTS));
  const rows=Array.from({length:23},(_,n)=>row(n)),transport=syncTransport(rows);
  await store('replace',{...state,libraryEntitlements:{version:1,scopes:[]}});
  let runner=E.createSync({fetcher:transport.fetch,store,settings:{pageSize:5,batchPages:2},...fast});
  let writes=0;const counted=changes=>{if(changes.libraryEntitlements)writes++;};chrome.storage.onChanged.addListener(counted);
  await runner.start({mode:'full',context,confirmed:true});await new Promise(resolve=>setTimeout(resolve,100));chrome.storage.onChanged.removeListener(counted);
  let view=await current();
  check(view.checkpoint.status==='completed'&&view.checkpoint.coverage==='accessible-pages-traversed'&&view.saved===23&&view.found===23,'installed initial sync traverses all pages across bounded batches');
  check(view.checkpoint.batches===3&&writes===3,'installed each batch commits observations and checkpoint in one write');
  check(view.checkpoint.historicalComplete===false&&view.checkpoint.reconciliationAuthority==='none','installed completed sync claims no historical completeness or deletion authority');
  await unchanged('installed sync preserves legacy purchases, history and corrections');
  check(!JSON.stringify(await chrome.storage.local.get(null)).includes('SYNTHETIC_SECRET'),'installed sync persistence excludes key values');

  transport.fail((path,init)=>init.method==='POST'&&init.body.get('_1_page')==='4','network');
  runner=E.createSync({fetcher:transport.fetch,store,settings:{pageSize:5,batchPages:2},...fast});await runner.start({mode:'full',context,confirmed:true});
  view=await current();check(view.checkpoint.status==='completed'&&view.checkpoint.refreshed===23&&view.saved===23,'installed interrupted network request retries and completes without duplicates');

  let signedOut=false;
  runner=E.createSync({fetcher:async(path,init)=>signedOut&&path==='/home/library'?{ok:false,status:0,type:'opaqueredirect',headers:{get:()=>null},text:async()=>''}:transport.fetch(path,init),store,settings:{pageSize:5,batchPages:2},...fast});
  runner.subscribe(v=>{if(v.phase==='waiting'&&v.checkpoint?.nextPage===3)signedOut=true;});await runner.start({mode:'full',context,confirmed:true});
  view=await current();check(runner.view.error==='signed-out'&&view.checkpoint.status==='stopped'&&view.checkpoint.reason==='signed-out'&&view.checkpoint.nextPage===3,'installed sign-in expiry stops safely at the checkpoint');
  signedOut=false;await runner.start({mode:'full',resume:view.checkpoint,context,confirmed:true});
  view=await current();check(view.checkpoint.status==='completed','installed stopped sync resumes after sign-in');

  const snapshot=H.createLibraryBackup(await chrome.storage.local.get(H.LIBRARY_STATE_DEFAULTS));let restored=false;
  runner=E.createSync({fetcher:transport.fetch,store,settings:{pageSize:5,batchPages:2},...fast});
  runner.subscribe(v=>{if(!restored&&v.phase==='waiting'&&v.checkpoint?.nextPage===3){restored=true;store('replace',H.restoreBackupState(snapshot));}});
  await runner.start({mode:'full',context,confirmed:true});
  view=await current();check(runner.view.error==='superseded'&&view.checkpoint.status==='completed'&&view.saved===23,'installed restore during a sync supersedes it and keeps the restored records');

  rows.unshift(row(100),row(101));
  runner=E.createSync({fetcher:transport.fetch,store,settings:{pageSize:5,batchPages:2,refreshPages:1},...fast});await runner.start({mode:'refresh',context,confirmed:true});
  view=await current();check(view.checkpoint.mode==='refresh'&&view.checkpoint.coverage==='recent-pages'&&view.checkpoint.added===2&&view.saved===25,'installed recent-purchase refresh adds new purchases without a full traversal');
  check(view.checkpoint.lastFull?.coverage==='accessible-pages-traversed','installed refresh keeps the last full sync result');
  await unchanged('installed refresh and restore preserve legacy purchases, history and corrections');

  // Key reminders of earlier purchases: a check that finds nothing new still revisits them, one bounded batch.
  // The three older purchases and parent-A (only 5 of its 25 keys are on the recent page) are due.
  const older=[0,1,2].map(n=>({...row(500+n),productEntitlementId:'parent-old-'+n}));rows.push(...older);
  runner=E.createSync({fetcher:transport.fetch,store,settings:{pageSize:5,batchPages:2},...fast});await runner.start({mode:'full',context,confirmed:true});
  const aged=await chrome.storage.local.get({libraryEntitlements:null}),monthAgo=new Date(Date.now()-30*86400000).toISOString();
  for(const o of aged.libraryEntitlements.scopes.find(x=>x.localAccountId===context.accountId).observations){o.observedAt=monthAgo;o.firstObservedAt=monthAgo;}
  await chrome.storage.local.set({libraryEntitlements:aged.libraryEntitlements});
  older[1].redeemedAt='2026-12-01T02:35:00.000Z';const legacyReminders=JSON.stringify((await chrome.storage.local.get({keyReminders:[]})).keyReminders);
  const pathsBefore=transport.paths().length;
  runner=E.createSync({fetcher:transport.fetch,store,settings:{pageSize:5,batchPages:2,refreshPages:1},...fast});await runner.start({mode:'refresh',context,confirmed:true});
  const revisits=transport.paths().slice(pathsBefore).filter(p=>/^\/home\/library\/parent-old-/.test(p));
  const saved=(await chrome.storage.local.get({libraryEntitlements:null})).libraryEntitlements.scopes.find(x=>x.localAccountId===context.accountId).observations;
  check(runner.view.phase==='completed'&&runner.view.checkpoint.added===0&&runner.view.reminders?.targets===4&&revisits.length===3,'installed check with no new purchase revisits each earlier purchase with a pending key once');
  check(saved.find(o=>o.nativeId==='native-501').eligibility.redeemedAt.state==='date'&&saved.find(o=>o.nativeId==='native-500').eligibility.redeemedAt.state==='none','installed revisit records a later reveal and keeps the other keys pending');
  check(HumbleLibraryBrowser.keyReminders(await chrome.storage.local.get(H.LIBRARY_STATE_DEFAULTS)).every(r=>r.title!=='Synthetic game 501'),'installed reminder list drops a key Humble now lists as revealed');
  check(JSON.stringify((await chrome.storage.local.get({keyReminders:[]})).keyReminders)===legacyReminders,'installed revisit leaves imported reminders and review state untouched');
  const quiet=transport.paths().length;runner=E.createSync({fetcher:transport.fetch,store,settings:{pageSize:5,batchPages:2,refreshPages:1},...fast});await runner.start({mode:'refresh',context,confirmed:true});
  check(!transport.paths().slice(quiet).some(p=>/parent-old-/.test(p)),'installed second check soon after revisits nothing again');
  rows.splice(rows.length-3,3);
  await unchanged('installed reminder revisit preserves legacy purchases, history and corrections');

  // Default 1,000-row pages through the installed worker and storage.
  await store('replace',{...state,libraryEntitlements:{version:1,scopes:[]}});
  const large=syncTransport(Array.from({length:2345},(_,n)=>row(1000+n)));writes=0;chrome.storage.onChanged.addListener(counted);
  await E.createSync({fetcher:large.fetch,store,...fast}).start({mode:'full',context,confirmed:true});await new Promise(resolve=>setTimeout(resolve,100));chrome.storage.onChanged.removeListener(counted);
  view=await current();check(view.checkpoint.status==='completed'&&view.checkpoint.coverage==='accessible-pages-traversed'&&view.checkpoint.pageSize===1000&&view.checkpoint.batches===3&&writes===3&&view.saved===2345,'installed default sync reads 1,000-row pages with one atomic write per page');
  await unchanged('installed large-page sync preserves legacy purchases, history and corrections');
  await installedBrowserChecks({check,store});
  await unchanged('installed Bundles & Orders browsing preserves legacy purchases, history and corrections');

  await installedFreshInstallChecks({store,check,row});

  // Leave an interrupted sync (status running, lease held) for the reload/restart phase.
  await store('replace',state);
  const interrupted=syncTransport(Array.from({length:8},(_,n)=>row(n)));let posts=0;interrupted.hang((path,init)=>init.method==='POST'&&++posts>1);
  E.createSync({fetcher:interrupted.fetch,store,settings:{pageSize:5,batchPages:1},...fast}).start({mode:'full',context,confirmed:true});
  const deadline=Date.now()+10000;while((await current()).checkpoint?.nextPage!==2&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,25));
  view=await current();check(view.checkpoint?.status==='running'&&view.checkpoint.nextPage===2&&view.saved===8,'installed sync is interrupted mid-run with a persisted checkpoint');
  // An Order History line saved before the restart; the resumed sync must keep it and date the purchase.
  const orderLine={ref:'runtime-order:line-1',name:'Synthetic Runtime Bundle',at:'2026-11-17T03:45:00.000Z'};
  const savedOrders=await store('entitlementOrders',{scope:{principalId:'principal-A',userId:'hub-A'},lines:[orderLine],state:{newest:'2026-11-17T03:45:00.000Z',resume:{page:2,newest:'2026-11-17T03:45:00.000Z'}}});
  check(savedOrders.lines===1&&savedOrders.dated===0,'installed Order History lines are saved for the synced account; none date a purchase without a matching name');
}
// A first install: no saved account, no earlier import. Then key-reminder navigation on the same data.
async function installedFreshInstallChecks({store,check,row}){
  const E=HumbleLibraryEntitlements,H=HumbleComicLibrary,tick=()=>new Promise(resolve=>setTimeout(resolve,50)),fire=(el,type)=>el.dispatchEvent(new Event(type,{bubbles:true}));
  await store('replace',{...H.LIBRARY_STATE_DEFAULTS});await chrome.storage.local.set({humbleAccountId:null,humbleProfileLabel:''});
  const context=await store('entitlementContext'),saved=await chrome.storage.local.get({humbleAccountId:null});
  check(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(context.accountId)&&saved.humbleAccountId===context.accountId&&context.profileLabel==='','installed fresh install gets a local account identity when the sync starts');
  await E.createSync({fetcher:syncTransport(Array.from({length:30},(_,n)=>row(n))).fetch,store,sleep:async()=>{}}).start({mode:'full',context,confirmed:true});
  let state=await chrome.storage.local.get(H.LIBRARY_STATE_DEFAULTS);const view=E.syncView(state);
  check(view.checkpoint.status==='completed'&&view.saved===30&&state.libraryItems.length===0&&state.purchaseSummaries.length===0,'installed fresh-install full sync saves Library records without creating historical purchases');
  await LibraryBrowser.renderOptions();
  const titles=document.getElementById('library-view-titles');titles.checked=true;fire(titles,'change');
  const size=document.getElementById('library-page-size');size.value='20';fire(size,'change');
  const rows=()=>[...document.querySelectorAll('#library-preview > li')];
  check(rows().length===20&&/Showing 20 of 30 items.*30 are only in your synced Humble Library/.test(document.getElementById('preview-note').textContent),'installed Titles view lists a native-only library with pagination');
  const search=document.getElementById('library-search');search.value='Synthetic game 17';fire(search,'input');
  check(rows().length===1&&/^Synthetic game 17 — 1 purchase/.test(rows()[0].textContent)&&/Steam activation: Unknown/.test(rows()[0].textContent),'installed Titles search finds a native-only title and keeps activation unknown');
  search.value='';fire(search,'input');size.value='50';fire(size,'change');
  check(/^30 Humble Library items saved for this account\. Last full sync finished /.test(document.getElementById('library-sync-status').textContent),'installed Options summarizes the finished sync');
  const groups=document.getElementById('library-view-groups');groups.checked=true;fire(groups,'change');
  check(document.querySelectorAll('#library-preview > li.library-group').length===1,'installed Bundles & Orders shows the native purchase with an empty historical library');
  titles.checked=true;fire(titles,'change');

  // Key reminders: a likely single match opens the item; a purchase with no Library match opens the Library.
  // Synthetic transport IDs are not UUIDs, so give this scenario route-shaped identifiers.
  const entitlements=structuredClone(state.libraryEntitlements),id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
  entitlements.scopes[0].observations.forEach((o,n)=>Object.assign(o,{parentTitle:'Synthetic Bundle',parentId:id(999),nativeId:id(n)}));
  const order=(key,name,titles)=>titles.map(title=>({title,kind:'game',source:'humble',purchaseKey:key,sourceBundle:name,purchasedAt:'2024-03-01T00:00:00.000Z'}));
  const reminder=(key,title)=>({id:key+title,purchaseKey:key,title,sourceBundle:'Synthetic Bundle',keyType:'Steam',status:'unrevealed',directRedeem:false,isExpired:false,checkedAt:'2026-01-01T00:00:00.000Z'});
  await store('replace',{...state,libraryItems:[...order('synthorder','Synthetic Bundle',['Synthetic game 3','Synthetic game 4']),...order('oldorder','Retired Bundle',['Gone'])],
    libraryEntitlements:entitlements,keyReminders:[reminder('synthorder','Synthetic game 3'),reminder('oldorder','Gone')],keyReminderScan:{complete:true,checkedAt:'2026-01-01T00:00:00.000Z'},openDirectPurchaseLinks:true});
  const before=await chrome.storage.local.get(H.LIBRARY_STATE_DEFAULTS);
  await LibraryBrowser.renderOptions();
  const cards=[...document.querySelectorAll('#key-reminder-list .key-reminder-card')],card=t=>cards.find(c=>c.querySelector('.key-reminder-heading span').textContent===t);
  const opened=[],create=chrome.tabs.create;chrome.tabs.create=async o=>{opened.push(o.url);};
  try{card('Synthetic game 3').querySelector('button').click();card('Gone').querySelector('button').click();await tick();}finally{chrome.tabs.create=create;}
  const target=entitlements.scopes[0].observations.find(o=>o.title==='Synthetic game 3').nativeId;
  check(card('Synthetic game 3').querySelector('button').textContent==='Open item'&&/Likely the same order as “Synthetic Bundle”/.test(card('Synthetic game 3').textContent)&&opened[0]==='https://www.humblebundle.com/home/library/content/'+target,'installed key reminder opens its likely Library item');
  check(card('Gone').querySelector('button').textContent==='Find in Library'&&opened[1]==='https://www.humblebundle.com/home/library'&&!opened.some(u=>u.includes('downloads?key=')),'installed key reminder without a Library match opens the Library, never an order-key link');
  state=await chrome.storage.local.get(H.LIBRARY_STATE_DEFAULTS);
  check(['keyReminders','keyReminderScan','libraryItems','libraryEntitlements'].every(k=>JSON.stringify(state[k])===JSON.stringify(before[k]))&&!(await chrome.storage.local.get({hclPurchaseFocus:null})).hclPurchaseFocus,'installed reminder navigation writes nothing');
}
async function installedSyncResume({store,check,checks}){
  const E=HumbleLibraryEntitlements,before=await chrome.storage.local.get(null),view=E.syncView(before);
  check(view.checkpoint?.status==='running'&&view.checkpoint.nextPage===2&&before.hclLibraryEntitlementLease,'installed interrupted checkpoint and lease survive reload and extension restart');
  const row=n=>({id:'native-'+n,title:'Synthetic game '+n,type:'steam',userId:'hub-A',productEntitlementId:'parent-A'});
  check(before.libraryEntitlements.scopes[0].orders?.lines?.['runtime-order:line-1']?.at==='2026-11-17T03:45:00.000Z','installed Order History lines survive reload and extension restart');
  // The resumed sync reads Order History: the saved line again and a new order on the new store.
  const newOrder={id:'runtime-order-2',createdAt:'2026-11-18T01:00:00.000Z',completedAt:null,orderState:'Complete',paymentState:'Paid',custom:{fields:{oryIdentityId:'principal-A',userHubUserId:'hub-A'}},lineItems:[{id:'line-1',name:{'en-US':'Another Synthetic Bundle'}}]};
  const orderTransport=syncTransport(Array.from({length:8},(_,n)=>row(n)),{title:'Synthetic Runtime Bundle',orders:[newOrder]});
  // After the reload the panel is idle: it offers to continue the unfinished purchase-date refresh and does not show one running.
  E.installPanel({fetcher:orderTransport.fetch,settings:{pageSize:5,batchPages:1,requestSpacingMs:500,batchDelayMs:2000}});
  const panel=document.getElementById('hcl-library-sync'),pstatus=panel.querySelector('[role="status"]'),datesButton=panel.querySelector('[data-action="dates"]');
  for(let n=0;n<200&&datesButton.hidden;n++)await new Promise(r=>setTimeout(r,25));
  check(!datesButton.hidden&&datesButton.textContent==='Continue refreshing purchase dates'&&!/Checking Humble Order History/.test(pstatus.textContent),'installed reloaded panel is idle and offers to continue an unfinished purchase-date refresh');
  const runner=E.createSync({fetcher:orderTransport.fetch,store,settings:{pageSize:5,batchPages:1},sleep:async()=>{}});
  await runner.start({mode:'full',resume:view.checkpoint,context:await store('entitlementContext'),confirmed:true});
  const after=await chrome.storage.local.get(null),done=E.syncView(after);
  check(done.checkpoint.status==='completed'&&done.checkpoint.coverage==='accessible-pages-traversed'&&done.saved===8&&done.checkpoint.added===0&&done.checkpoint.refreshed===8,'installed sync resumes after restart from the checkpoint without duplicates');
  check(['libraryItems','purchaseSummaries','mediaTypeOverrides','historicalLibraryItems','historicalPurchaseSummaries','profileArchives'].every(k=>JSON.stringify(after[k])===JSON.stringify(before[k])),'installed resumed sync leaves legacy purchases, history and corrections unchanged');
  check(!after.hclLibraryEntitlementLease,'installed completed sync releases its lease');
  // The resumed full sync finished the saved refresh position (page 2). Refresh purchase dates then reads the whole Order History again, without Library pages.
  const sent=orderTransport.paths().length;datesButton.click();
  for(let n=0;n<400&&!/^Checked.*date coverage/.test(pstatus.textContent);n++)await new Promise(r=>setTimeout(r,25));
  const refreshed=await chrome.storage.local.get(null),dated=E.syncView(refreshed).orders,paths=orderTransport.paths().slice(sent);
  check(/^Checked 1 order \(1 new\)\. No additional purchase dates found\. Every saved Library purchase now has a purchase date\. Extension options shows date coverage for all your titles\./.test(pstatus.textContent)&&paths.length===2&&paths.every(p=>p.startsWith('/home/purchases?page='))&&dated?.lines===2&&dated.dated===1&&E.orderDates(E.collection(refreshed.libraryEntitlements).scopes[0]).get('parent-A')?.purchasedAt==='2026-11-17T03:45:00.000Z','installed Refresh purchase dates reads only Order History, reports orders checked and new, and keeps the purchase dated');
  check(JSON.stringify(refreshed.libraryEntitlements.scopes[0].observations)===JSON.stringify(after.libraryEntitlements.scopes[0].observations)&&['libraryItems','purchaseSummaries'].every(k=>JSON.stringify(refreshed[k])===JSON.stringify(after[k])),'installed purchase-date refresh leaves purchases, first-synced times and imports unchanged');
  // A genuine sign-in problem says so, without claiming orders were checked or nothing was found.
  const stored=JSON.stringify((await chrome.storage.local.get(null)).libraryEntitlements);
  orderTransport.signOut();datesButton.click();
  for(let n=0;n<400&&!/no longer signed in/.test(pstatus.textContent);n++)await new Promise(r=>setTimeout(r,25));
  check(/^Humble did not show your Order History because this tab is no longer signed in./.test(pstatus.textContent)&&!/Checked|No additional|still have no purchase date/.test(pstatus.textContent)&&JSON.stringify((await chrome.storage.local.get(null)).libraryEntitlements)===stored,'installed signed-out refresh explains the sign-in problem, reports no check and changes nothing');
  panel.remove();
  const firsts=s=>JSON.stringify(s.libraryEntitlements.scopes.flatMap(x=>x.observations.map(o=>[o.nativeId,o.firstObservedAt])).sort());
  check(before.libraryEntitlements.scopes.every(s=>s.observations.length&&s.observations.every(o=>typeof o.firstObservedAt==='string'))&&firsts(after)===firsts(before),'installed first-seen times survive extension restart and are kept by the resumed sync');
  return {checks};
}
