import assert from 'node:assert/strict';
import test from 'node:test';
import {createControlPlaneProjection} from '../src/application/controlPlaneProjection.mjs';

test('control-plane snapshots and deltas await decoration and strip internal readiness facts',async()=>{
 const row={id:'s1',timelineRevision:9,lastAgentMessageSequence:7,__clientReadiness:{mailbox:{pendingCount:2}}};
 const decorate=async({__clientReadiness,...session})=>({...session,mailboxPendingCount:__clientReadiness.mailbox.pendingCount});
 const calls=[];const projection=createControlPlaneProjection({store:{
  readClientControlPlaneSnapshot:async input=>{calls.push(input);return {revision:12,state:{sessions:[row]}};},
  readClientControlPlaneChanges:async after=>({baseRevision:after,revision:12,upserts:{sessions:[row]}}),
  readClientControlPlaneEntity:async()=>row
 },environmentName:'test',decorateSessionForClient:decorate});
 const snapshot=await projection.readControlPlaneSnapshotEnvelope();
 assert.equal(snapshot.revision,12);assert.equal(snapshot.state.sessions[0].mailboxPendingCount,2);
 assert.equal(snapshot.state.sessions[0].timelineRevision,9);assert.equal('__clientReadiness' in snapshot.state.sessions[0],false);
 assert.deepEqual((await projection.readControlPlaneChanges(10)).upserts.sessions,snapshot.state.sessions);
 assert.deepEqual(await projection.readControlPlaneEntity('session','s1'),snapshot.state.sessions[0]);
 assert.deepEqual(calls,[{environment:'test'}]);
});

test('a runtime readiness transition during the database read uses the current observation with one database read',async()=>{
 let generation=0,reads=0;const decorate=async session=>({...session,runtime:generation});
 decorate.waitForProjection=async()=>{};decorate.projectionGeneration=()=>generation;
 const projection=createControlPlaneProjection({store:{readClientControlPlaneSnapshot:async()=>{
  reads++;if(reads===1)generation++;return {revision:reads,state:{sessions:[{id:'s1'}]}};
 }},decorateSessionForClient:decorate});
 const snapshot=await projection.readControlPlaneSnapshotEnvelope();assert.equal(reads,1);assert.equal(snapshot.revision,1);assert.equal(snapshot.state.sessions[0].runtime,1);
});

test('persistently changing runtime observations cannot publish an unstable envelope',async()=>{
 let generation=0;const decorate=async session=>{generation++;return session;};decorate.projectionGeneration=()=>generation;
 const projection=createControlPlaneProjection({store:{readClientControlPlaneSnapshot:async()=>({revision:1,state:{sessions:[{id:'s1'}]}})},decorateSessionForClient:decorate});
 await assert.rejects(projection.controlPlaneSnapshot(),{code:'STATE_SNAPSHOT_UNSTABLE'});
});
