// F-P2-10 (D11): exported backups contain no raw Humble account IDs; Library
// scopes are keyed by a local installation secret and re-established safely.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,copy,accountId} from './library-entitlements-fixture.mjs';

const RAW=['principal-A','hub-A'];
const canary=value=>{const text=JSON.stringify(value);for(const raw of RAW)assert(!text.includes(raw),'raw Humble account ID '+raw+' in export');};
async function exported(f,extra={}){return f.H.exportLibraryBackup({...f.stored,...extra},f.area);}

test('exported backup keys every Library scope identity, including archived accounts, without changing entitlements',async()=>{
  const f=fixture();await f.collect();
  const local=f.stored;assert.equal(local.libraryEntitlements.scopes[0].principalId,'principal-A','local storage keeps working identities');
  const archive={profileLabel:'Earlier',backup:copy(f.H.createLibraryBackup({...local,humbleAccountId:'22222222-2222-4222-8222-222222222222',humbleProfileLabel:'Earlier',profileArchives:[]}))};
  const backup=await exported(f,{profileArchives:[archive]});
  canary(backup);assert(!JSON.stringify(backup).includes('hclInstallSecret'),'the installation secret is never exported');
  const scope=backup.libraryEntitlements.scopes[0];
  assert(f.E.isPseudonymous(scope.principalId)&&f.E.isPseudonymous(scope.userId));
  assert.equal(scope.observations.length,local.libraryEntitlements.scopes[0].observations.length);
  assert(scope.observations.every(r=>r.scope.principalId===scope.principalId&&r.scope.userId===scope.userId));
  assert.deepEqual(scope.observations.map(r=>[r.nativeId,r.title]),local.libraryEntitlements.scopes[0].observations.map(r=>[r.nativeId,r.title]));
  assert.equal(scope.localAccountId,accountId);
  // Exports are deterministic per installation and validate as ordinary backups.
  const {exportedAt:_a,...first}=backup,{exportedAt:_b,...second}=await exported(f,{profileArchives:[archive]});assert.deepEqual(second,first);
  f.H.restoreBackupState(backup);
});

test('restoring on the same installation maps keyed identities back; matching and Library checks continue',async()=>{
  const f=fixture();await f.collect();const before=f.stored.libraryEntitlements;const backup=await exported(f);
  await f.writer.execute('restore',[backup]);
  assert.deepEqual(f.stored.libraryEntitlements.scopes.map(s=>[s.principalId,s.userId,s.observations.length]),before.scopes.map(s=>[s.principalId,s.userId,s.observations.length]));
  const again=await f.collect();assert.equal(again.saved,8);assert.equal(f.stored.libraryEntitlements.scopes.length,1);
});

test('a backup restored on another installation re-establishes the scope at the next Library check (continuity)',async()=>{
  const source=fixture();await source.collect();const backup=await exported(source);
  const target=fixture({initial:{humbleAccountId:accountId,humbleProfileLabel:'A'}});
  await target.writer.execute('restore',[backup]);
  const keyed=target.stored.libraryEntitlements.scopes[0];assert(target.E.isPseudonymous(keyed.principalId),'keys from another installation stay keyed until checked');
  canary(target.stored.libraryEntitlements);
  // Matching still uses the restored entitlements before any check.
  assert.equal(keyed.observations.length,8,'restored entitlements remain available before any check');
  assert.equal(await target.store('entitlementOrderState'),null,'date refresh waits for the next Library check');
  const checked=await target.collect();assert.equal(checked.saved,8);
  const scope=target.stored.libraryEntitlements.scopes;assert.equal(scope.length,1);assert.equal(scope[0].principalId,'principal-A');assert.equal(scope[0].observations.length,8);
  assert(scope[0].observations.every(r=>r.scope.principalId==='principal-A'));
});

test('same-installation keys reject a different signed-in Humble account; nothing is rebound',async()=>{
  const f=fixture();await f.collect();const backup=await exported(f);
  const keyed=copy(backup.libraryEntitlements);
  // Simulate the saved state holding this installation's keys (for example after an archive round trip).
  await f.area.set({libraryEntitlements:keyed});
  await assert.rejects(f.store('entitlementBegin',{confirmed:true,scope:{principalId:'principal-B',userId:'hub-B'}}),/different Humble Library/);
  assert.deepEqual(f.stored.libraryEntitlements,keyed);
});

test('Presumption of Library Accessibility: an invalid entitlement collection never blocks imported purchases from matching', async () => {
  const f=fixture({initial:{libraryItems:[{title:'Imported synthetic book',kind:'book',sourceBundle:'Synthetic'}]}});await f.collect();
  const state=f.stored;assert(f.E.matchingItems(state).length>0,'entitlements normally contribute');
  const broken={...state,libraryEntitlements:{version:1,scopes:[{...state.libraryEntitlements.scopes[0],localAccountId:'not-a-uuid'}]}};
  assert.throws(()=>f.E.collection(broken.libraryEntitlements),/Library account binding/,'the collection is still rejected for writes');
  assert.equal(f.E.matchingItems(broken).length,0,'invalid entitlements contribute nothing');
  assert.equal(f.E.readableScopes(broken.libraryEntitlements).length,0);
});
