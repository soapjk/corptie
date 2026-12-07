import test from 'node:test';
import assert from 'node:assert/strict';
import {createSessionReadinessProjection} from '../src/application/sessionReadinessProjection.mjs';
function fixture(store={}){
 const calls=[];const projection=createSessionReadinessProjection({store:{touchClientProviderReadiness:async ids=>calls.push(['touch',ids]),...store},
  agentProviderRegistry:{descriptors:()=>[{id:'provider',aliases:['alias'],displayName:'Provider'}],resolveId:id=>id==='alias'?'provider':id,
   decorateSession:(_id,session)=>({...session,actions:{send:{available:true}}}),get:()=>({}),supports:()=>false},
  scheduleStateSyncPublish:()=>calls.push(['publish']),readBindingProbe:()=>({invalidateProvider:id=>calls.push(['invalidate',id]),readiness:()=>null}),
  readFallbackBindingReadiness:()=>null});return {...projection,calls};
}
test('readiness touches canonical and alias identities before publishing and ignores unchanged observations',async()=>{
 const f=fixture();await f.setProviderRuntimeReadiness('alias',{state:'ready'});
 assert.deepEqual(f.calls,[['touch',['provider','alias']],['publish']]);
 await f.setProviderRuntimeReadiness('provider',{state:'ready'});assert.equal(f.calls.length,2);
 await f.setProviderRuntimeReadiness('provider',{state:'not_ready',reasonCode:'FAILED'});
 assert.deepEqual(f.calls.slice(2),[['invalidate','provider'],['touch',['provider','alias']],['publish']]);
});
test('an unacknowledged readiness revision is not presented as ready',async()=>{
 const f=fixture({touchClientProviderReadiness:async()=>{throw Object.assign(new Error('lost ACK'),{code:'STORE_QUEUE_TIMEOUT',outcome:'unknown'});}});
 await assert.rejects(f.setProviderRuntimeReadiness('provider',{state:'ready'}));
 await assert.rejects(f.decorateSessionForClient({id:'s1',provider:'provider',__clientReadiness:{}}));
 assert.deepEqual(f.calls,[]);
});
test('one supplied snapshot supplies mailbox, Tool and verification facts without another database read',async()=>{
 const f=fixture({readClientReadinessSnapshots:()=>assert.fail('unexpected extra read')});await f.setProviderRuntimeReadiness('provider',{state:'ready'});
 const input={id:'s1',provider:'provider',status:'complete',deliveryStatus:'queued',__clientReadiness:{
  logicalSession:{logicalSessionId:'logical:s1',activeBinding:{bindingId:'b',state:'active'}},mailbox:{pendingCount:2,unreadCount:3},
  verificationPause:{instructionId:'i'},executionWait:{jobId:'j',message:'Waiting for integration'}}};
 const value=await f.decorateSessionForClient(input);assert.equal(value.mailboxPendingCount,2);assert.equal(value.mailboxUnreadCount,3);
 assert.equal(value.verificationPause.instructionId,'i');assert.equal(value.activityStatus,'Waiting for integration');assert.equal(value.canSend,true);
 assert.equal('__clientReadiness'in value,false);assert.equal(input.activityStatus,undefined);
});
test('null Sessions stay absent',async()=>{assert.equal(await fixture().decorateSessionForClient(null),null);});

for (const failure of [
  { name: 'a rejected SQLite lock', code: 'ERR_SQLITE_ERROR', storageBusy: true, message: 'database is locked' },
  { name: 'a queue timeout before submission', code: 'STORE_QUEUE_TIMEOUT', outcome: 'not_submitted',
    message: 'The operation expired before submission to SQLite.' }
]) {
  test(`${failure.name} keeps reads available and retries the readiness write`, async () => {
    let attempts = 0;
    const f = fixture({ touchClientProviderReadiness: async () => {
      if (++attempts === 1) throw Object.assign(new Error(failure.message),
        { code: failure.code, storageBusy: failure.storageBusy, outcome: failure.outcome });
    } });
    const session = { id: 's1', provider: 'provider', __clientReadiness: {
      logicalSession: { logicalSessionId: 'logical:s1', activeBinding: { bindingId: 'live', state: 'active' } }
    } };
    await f.setProviderRuntimeReadiness('provider', { state: 'ready' });
    await f.decorateSessionForClient.waitForProjection();
    assert.equal((await f.decorateSessionForClient(session)).activityStatus, 'Provider is preparing to accept Session messages.');
    const deadline = Date.now() + 3_000;
    while (attempts < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    await f.decorateSessionForClient.waitForProjection();
    assert.equal(attempts, 2);
    assert.equal((await f.decorateSessionForClient(session)).activityStatus, undefined);
    assert.deepEqual(f.calls, [['publish']]);
  });
}

test('reading another provider does not wait for an uncommitted readiness write', {timeout:1000}, async () => {
  const write = Promise.withResolvers();
  const f = fixture({touchClientProviderReadiness: () => write.promise});
  const pending = f.setProviderRuntimeReadiness('provider', {state:'ready'});
  try {
    const row = await f.decorateSessionForClient({id:'other-session', provider:'other', __clientReadiness:{}});
    assert.equal(row.id, 'other-session');
  } finally {
    write.resolve();
    await pending;
  }
});
