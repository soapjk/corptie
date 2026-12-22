import assert from 'node:assert/strict';
import test from 'node:test';
import {StateSyncService, deliveredStateRevision} from '../src/application/stateSyncService.mjs';
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};};
const service=(ports={})=>new StateSyncService({revision:async()=>4,snapshot:async()=>({revision:4,state:{sessions:[{id:'s1'}]}}),changes:async after=>({baseRevision:after,revision:4,upserts:{sessions:[]}}),...ports});

test('snapshot normalizes every collection and shares an immutable payload per revision',async()=>{
 let builds=0;const sync=service({snapshot:async()=>{builds++;return {revision:4,state:{sessions:[{id:'s1'}]}};}});
 const [a,b]=await Promise.all([sync.snapshot(),sync.snapshot()]);
 assert.equal(a,b);assert.equal(builds,1);assert.deepEqual(a.state.sessions,[{id:'s1'}]);
 for(const key of ['workerSessions','projects','agents','skills','repositories','integrationRuns'])assert.deepEqual(a.state[key],[]);
 assert.equal(await sync.snapshot(),a);assert.equal(sync.diagnostics().snapshotBuilds,1);
});

test('the Worker envelope revision names its payload even if the live revision advances',async()=>{
 let revision=4;const pending=deferred();const sync=service({revision:async()=>revision,snapshot:()=>pending.promise});
 const first=sync.snapshot();revision=5;pending.resolve({revision:4,state:{sessions:[{id:'s1',status:'running'}]}});
 const snapshot=await first;assert.equal(snapshot.revision,4);assert.equal(snapshot.state.sessions[0].status,'running');
});

test('a late or stale snapshot cannot move the cached revision backward or replace its equal-revision state',async()=>{
 let revision=5,next={revision:5,state:{sessions:[{id:'s1',status:'complete'}]}};
 const sync=service({revision:async()=>revision,snapshot:async()=>next});const original=await sync.snapshot();
 revision=6;next={revision:4,state:{sessions:[{id:'s1',status:'running'}]}};
 assert.equal(await sync.snapshot(),original);
 next={revision:5,state:{sessions:[]}};assert.equal(await sync.snapshot(),original);
});

test('failed reads preserve the cache, release singleflight and can recover',async()=>{
 let fail=true;const sync=service({snapshot:async()=>{if(fail)throw Object.assign(new Error('read timed out'),{code:'STORE_READ_TIMEOUT'});return {revision:4,state:{}};}});
 await assert.rejects(sync.snapshot(),{code:'STORE_READ_TIMEOUT'});assert.equal(sync.diagnostics().cachedRevision,null);
 fail=false;assert.equal((await sync.snapshot()).revision,4);
});

test('same-cursor concurrent change requests share one read; different cursors remain independent',async()=>{
 const pending=deferred(),calls=[];const sync=service({changes:async after=>{calls.push(after);await pending.promise;return {baseRevision:after,revision:8};}});
 const requests=[sync.changesAfter(3),sync.changesAfter(3),sync.changesAfter(7)];pending.resolve();
 const [a,b,c]=await Promise.all(requests);assert.equal(a,b);assert.equal(c.baseRevision,7);assert.deepEqual(calls,[3,7]);
});

test('invalid cursors request a snapshot without dispatching an invalid Worker command',async()=>{
 const sync=service({changes:()=>assert.fail('invalid cursor dispatched')});
 for(const value of [-1,NaN,Infinity,1.5])assert.deepEqual(await sync.changesAfter(value),{snapshotRequired:true,currentRevision:4});
});

test('SSE cursor acknowledges exactly the delivered frame',()=>{
 assert.equal(deliveredStateRevision({snapshotRequired:true,currentRevision:42},{revision:41}),41);
 assert.equal(deliveredStateRevision({revision:42}),42);
 assert.throws(()=>deliveredStateRevision({snapshotRequired:true}),{code:'STATE_DELIVERY_REVISION_INVALID'});
});
