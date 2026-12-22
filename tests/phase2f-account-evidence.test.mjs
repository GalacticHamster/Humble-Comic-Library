// SPDX-License-Identifier: GPL-3.0-or-later
// Independent review finding 4: contradictory account evidence. A key made by
// this installation that does not match the identity held for a saved account is
// affirmative evidence of a different Humble account and must never be combined
// with it by local account ID; a rejected Library check start must leave account
// state unchanged. Unavailable evidence keeps ordinary single-account use working
// (Presumption of Account Continuity). Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,copy,accountId} from './library-entitlements-fixture.mjs';

const B={principalId:'principal-B',userId:'hub-B'};
const toB=f=>f.E.mapScopeIds(f.stored.libraryEntitlements,v=>v==='principal-A'?'principal-B':v==='hub-A'?'hub-B':null);
async function keyedBackup(f){return f.H.exportLibraryBackup(f.stored,f.area);}
const scopes=f=>f.stored.libraryEntitlements.scopes;

test('review F4: a same-installation key that contradicts the saved identity is not combined by local account ID',async()=>{
  const f=fixture();await f.collect();const backup=await keyedBackup(f);
  // The saved account now holds a different Humble Library (B) under the same local account ID.
  await f.area.set({libraryEntitlements:toB(f)});
  await f.writer.execute('restore',[backup]);
  const restored=scopes(f)[0];
  assert(f.E.isPseudonymous(restored.principalId),'the contradicting key stays as evidence, never rebound to B');
  assert.notEqual(restored.principalId,'principal-B');assert.equal(restored.observations.length,8,'entitlements stay available');
  // User-resolvable at the next Library check: B is refused with a clear message, A re-establishes.
  const before=copy(f.stored);
  await assert.rejects(f.store('entitlementBegin',{confirmed:true,scope:B}),/different Humble Library/);
  assert.deepEqual(f.stored,before,'the refused check changed nothing');
  const checked=await f.collect();assert.equal(checked.saved,8);
  assert.equal(scopes(f)[0].principalId,'principal-A');
});

test('review F4: cross-installation and regenerated-secret restores keep continuity for the same saved account',async()=>{
  for(const secret of ['other-installation','regenerated','missing']){
    const source=fixture();await source.collect();const backup=await keyedBackup(source);
    const target=fixture({initial:{humbleAccountId:accountId,humbleProfileLabel:'A'}});await target.collect();
    if(secret==='regenerated')await target.area.set({hclInstallSecret:{version:1,secretId:'99999999-9999-4999-8999-999999999999',secretHex:'9'.repeat(64)}});
    if(secret==='missing')await target.area.remove(['hclInstallSecret']);
    await target.writer.execute('restore',[backup]);
    assert.equal(scopes(target)[0].principalId,'principal-A',`${secret}: the same saved account keeps its current identity`);
    assert.equal(scopes(target)[0].observations.length,8);
  }
});

test('review F4: missing identity evidence never blocks ordinary single-account checks',async()=>{
  const f=fixture();await f.collect();
  const backup=f.H.createLibraryBackup(f.stored);delete backup.libraryEntitlements;
  await f.writer.execute('restore',[backup]);
  const checked=await f.collect();assert.equal(checked.saved,8,'the next Library check proceeds');
});

test('review F4: a rejected scan start leaves account state unchanged (no rebinding, no secret)',async()=>{
  const source=fixture();await source.collect();const backup=await keyedBackup(source);
  const target=fixture({initial:{humbleAccountId:accountId,humbleProfileLabel:'A'}});
  await target.writer.execute('restore',[backup]);
  assert(target.E.isPseudonymous(scopes(target)[0].principalId),'precondition: keyed from another installation');
  await target.area.remove(['hclInstallSecret']);
  const rejections=[
    async()=>{await target.area.set({hclLibraryEntitlementLease:{id:'00000000-0000-4000-8000-00000000000a',syncId:'00000000-0000-4000-8000-00000000000b',tabId:3}});return target.store('entitlementBegin',{confirmed:true,revisit:true,scope:{principalId:'principal-A',userId:'hub-A'}});},
    async()=>{await target.area.set({hclLibraryEntitlementLease:null});return target.store('entitlementBegin',{confirmed:true,sync:{invalid:true},scope:{principalId:'principal-A',userId:'hub-A'}});},
  ];
  for(const reject of rejections){
    const before=copy(target.stored),writes=target.writeCount;
    await assert.rejects(reject());
    const after=target.stored;
    assert.deepEqual(after.libraryEntitlements,before.libraryEntitlements,'scope identity unchanged after a rejected start');
    assert.equal(after.hclInstallSecret,undefined,'no installation secret was created by a rejected start');
    assert(target.writeCount-writes<=1,'only the test setup wrote');
  }
  // An admitted start re-establishes the identity in the same write as its admission.
  await target.area.set({hclLibraryEntitlementLease:null});
  const checked=await target.collect();assert.equal(checked.saved,8);assert.equal(scopes(target)[0].principalId,'principal-A');
});

test('review F4: two saved accounts on one installation never exchange identities on restore',async()=>{
  const a=fixture();await a.collect();
  const second='22222222-2222-4222-8222-222222222222';
  const scopeB={...copy(scopes(a)[0]),localAccountId:second,profileLabel:'B',principalId:'principal-B',userId:'hub-B',observations:scopes(a)[0].observations.map(r=>({...r,scope:B}))};
  await a.area.set({libraryEntitlements:a.E.collection({version:1,scopes:[scopes(a)[0],scopeB]})});
  const backup=await keyedBackup(a);
  await a.writer.execute('restore',[backup]);
  const byAccount=Object.fromEntries(scopes(a).map(s=>[s.localAccountId,s.principalId]));
  assert.deepEqual(byAccount,{[accountId]:'principal-A',[second]:'principal-B'});
});
