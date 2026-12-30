import * as failedInventory from "../src/store/migrations/versions/0064-failed-session-list.mjs";
import * as shadowInventory from "../src/store/migrations/versions/0063-session-list-shadows.mjs";
import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import assert from 'node:assert/strict';
import { unifiedSearch } from "../src/store/unifiedSearch.mjs";
import test from 'node:test';
import {createClientProjectionDomain} from '../src/store/clientProjectionDomain.mjs';
import {ClientReadAPI} from '../src/application/clientReadAPI.mjs';
import {ClientSessionAPI} from '../src/application/clientSessionAPI.mjs';
import {clientSessionOwnershipCommand} from '../src/application/clientSessionOwnershipCommands.mjs';
import {ProjectApplicationService} from '../src/application/projectApplicationService.mjs';
import {createControlPlaneProjection} from '../src/application/controlPlaneProjection.mjs';
import {createSessionReadinessProjection} from '../src/application/sessionReadinessProjection.mjs';
import {clientProjectionFixture} from './helpers/clientProjectionFixture.mjs';

test('database projection executors reject main-thread entry',()=>assert.throws(()=>createClientProjectionDomain({}),/Worker/));

test("paired Super Agent commands target the logical worker and preserve its revision", async t => {
    const f = await clientProjectionFixture(t);
    const session = f.addSession();
    f.seed.bindSessionToWorkerSession(session.id, f.task.id, f.project.id);
    const other = f.addSession("session:other", {sessionKind:"assistantChat",workerSessionId:null});
    const projects = new ProjectApplicationService({store:f.store});
    let checks = 0;
    projects.assertCoordinationCanEnable = task => {
      assert.equal(task.legacy_session_id, session.id);
      checks++;
      if (checks === 1) throw Object.assign(new Error("unsupported"), {code:"COORDINATION_ISOLATION_UNSUPPORTED",statusCode:409});
    };
    const api = new ClientSessionAPI({store:f.store, messageStore:f.store, entityCommands:{
      patchOwnedSessionMode: projects.patchOwnedSessionMode.bind(projects)
    }});
    await api.schemaReady;
    const mobile = new ClientReadAPI(f.store);
    const page = async () => (await mobile.list("sessions",new URLSearchParams())).items;
    const initial = await page();
    const worker = initial.find(row => row.id === session.id);
    assert.equal(worker.superAgentEnabled,false);
    assert.equal(Object.hasOwn(initial.find(row => row.id === other.id),"superAgentEnabled"),false);
    const selected = [], changed = [];
    projects.setSessionMode = (id, runtime, enabled) => committed => selected.push({id,runtime,enabled,committed});
    projects.onCoordinationChanged = id => changed.push(id);
    const identity = {deviceId:"paired-super-mode"};
    const change = (requestId, coordinationEnabled, owner = worker.logicalSessionId) =>
      clientSessionOwnershipCommand(api,identity,owner,"update",{requestId,coordinationEnabled},()=>identity);
    const rejected = await change("reject_123", true);
    assert.equal(rejected.status,"rejected");
    assert.equal(rejected.errorCode,"COORDINATION_ISOLATION_UNSUPPORTED");
    const enabled = await change("enable_123",true);
    assert.equal(enabled.status,"completed");
    assert.equal(enabled.entityResult.logicalSessionId,worker.logicalSessionId);
    assert.equal(enabled.entityResult.sessionId,session.id);
    assert.equal(enabled.entityResult.workerSessionId,f.task.id);
    assert.equal(enabled.entityResult.coordinationEnabled,true);
    assert.ok(enabled.entityResult.ownershipRevision > worker.superAgentRevision);
    const repeated = await change("enable_123",true);
    assert.deepEqual(repeated.entityResult,enabled.entityResult);
    assert.equal(checks,2);
    const current = (await mobile.realtimeSnapshot()).sessions.find(row => row.id === session.id);
    assert.equal(current.superAgentEnabled,true);
    assert.equal(current.superAgentRevision,enabled.entityResult.ownershipRevision);
    assert.equal(f.seed.getSession(session.id).superAgentEnabled,true);
    assert.equal(Boolean(f.seed.getWorkerSession(f.task.id).coordination_enabled),true);
    assert.equal(Boolean(f.seed.getSessionOwnership(worker.logicalSessionId).coordinationEnabled),true);
    const disabled = await change("disable_123",false);
    assert.equal(disabled.status,"completed");
    assert.deepEqual(selected, [true,false].map(enabled => ({id:f.task.id, runtime:session.id, enabled, committed:true})));
    assert.deepEqual(changed, [f.task.id,f.task.id]);
    assert.equal((await page()).find(row => row.id === session.id).superAgentEnabled,false);
    assert.equal(checks,2);
    const chat = await change("not_worker",true,"logical:" + other.id);
    assert.equal(chat.status,"rejected");
    assert.equal(chat.errorCode,"COORDINATION_SESSION_REQUIRED");
});

test("session lists preserve both shadows on startup, pagination, resume and archive without granting worker ownership", async t => {
  const f = await clientProjectionFixture(t);
  const parent = f.addSession();
  const before = f.seed.stateRevision();
  const summary = f.addSession("session:summary");
  const request = f.addSession("session:request");
  const db = f.seed.db;
  db.run(`INSERT INTO coordination_shadow_sessions
    (main_session_id,parent_worker_session_id,shadow_session_id,state,scope_json,created_at,updated_at)
    VALUES (?,?,?,'ready','{}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`, [parent.id, parent.id, summary.id]);
  db.run(`INSERT INTO coordination_requests
    (request_id,main_session_id,parent_worker_session_id,message_id,shadow_session_id,created_at,updated_at)
    VALUES ('req',?,?,'msg',?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`, [parent.id, parent.id, request.id]);

  const check = rows => {
    for (const { id } of [summary, request]) {
      const matches = rows.filter(s => s.id === id);
      assert.equal(matches.length, 1);
      assert.equal(matches[0].sessionPurpose, "coordinationShadow");
      assert.equal(matches[0].shadowOwnerSessionId, parent.logicalSessionId);
      assert.equal(matches[0].logicalSessionId, id);
      assert.equal(matches[0].workerSessionId, parent.id);
    }
  };
  const desktop = (await f.store.readClientControlPlaneSnapshot({})).state;
  const inventory = await f.store.readClientInventorySnapshot();
  for (const state of [desktop, inventory]) {
    check(state.sessions);
    assert.deepEqual(state.workerSessions.map(row => row.id), [parent.id]);
    assert.equal(state.workerSessions[0].currentSessionId, parent.id);
  }
  check((await f.store.readClientControlPlaneChanges(before, {})).upserts.sessions);
  check((await f.store.readClientInventoryChanges(before)).upserts.sessions);
  const api = new ClientReadAPI(f.store);
  const params = new URLSearchParams({ limit: "1" });
  const rows = [];
  for (;;) {
    const page = await api.list("sessions", params);
    rows.push(...page.items);
    if (!page.hasMore) break;
    params.set("cursor", page.nextCursor);
  }
  check(rows);
  assert.deepEqual(f.seed.listSessions().map(s => s.id), [parent.id]);
  db.run("UPDATE logical_sessions SET title='ShadowExample' WHERE logical_session_id=?", [summary.id]);
  const hit = unifiedSearch(f.seed, new URLSearchParams({ q: "ShadowExample" })).items.find(row => row.sessionId === summary.id);
  assert.ok(hit);
  assert.equal(hit.workerSessionId ?? null, null);
  const checkpoint = inventory.revision;
  shadowInventory.apply(db);
  assert.ok(shadowInventory.verify(db));
  const resumed = await f.store.readClientInventoryChanges(checkpoint);
  assert.equal(resumed.reset, true);
  check(resumed.upserts.sessions);
  assert.equal((await f.store.readClientControlPlaneChanges(checkpoint, {})).snapshotRequired, true);
  db.run("UPDATE logical_sessions SET archived=1 WHERE logical_session_id IN (?,?)", [summary.id, request.id]);
  check((await api.list("sessions", new URLSearchParams({ archived: "true" }))).items);
  check((await f.store.readClientSessionPage({ archived: true }, {})).items);
});

test("Work titles can join a current worker across both list snapshots and turn-only changes", async t => {
  const f = await clientProjectionFixture(t);
  const session = f.addSession();
  f.seed.bindSessionToWorkerSession(session.id, f.task.id, f.project.id);
  const turn = {sessionId: session.id, bindingId: "binding:work", routingVersion: 1, turnId: "turn:work"};
  const mobile = new ClientReadAPI(f.store);
  const snapshot = await f.store.readClientControlPlaneSnapshot({});
  const inventory = await mobile.realtimeSnapshot();
  const checkBinding = (task, worker) => {
    assert.equal(task.currentSessionId, worker.id);
    assert.equal(worker.logicalSessionId, worker.id);
    assert.equal(worker.workerSessionId, task.id);
    assert.equal(worker.projectId, task.projectId);
    assert.equal(worker.sessionKind, "worker");
  };
  for (const list of [snapshot.state, inventory]) {
    const task = list.workerSessions.find(row => row.id === f.task.id);
    const worker = list.sessions.find(row => row.id === session.id);
    checkBinding(task, worker);
    assert.equal(worker.executionStatus, "completed");
    assert.equal(task.id, worker.logicalSessionId);
  }
  let revision = snapshot.revision;
  assert.equal(inventory.revision, revision);
  for (const executionStatus of ["running", "completed"]) {
    f.seed.upsertSessionTurn({...turn, executionStatus});
    const desktop = await f.store.readClientControlPlaneChanges(revision, {});
    const device = await f.store.readClientInventoryChanges(revision);
    assert.equal(desktop.snapshotRequired, false);
    assert.equal(device.reset, false);
    assert.equal(device.revision, desktop.revision);
    assert.deepEqual(desktop.upserts.workerSessions, []);
    assert.equal(desktop.upserts.sessions[0].status, "complete");
    assert.equal(desktop.upserts.sessions[0].executionStatus, executionStatus);
    assert.equal(device.upserts.sessions[0].executionStatus, executionStatus);
    assert.equal(device.upserts.sessions[0].superAgentEnabled, false);
    assert.ok(Number.isSafeInteger(device.upserts.sessions[0].superAgentRevision));
    checkBinding(snapshot.state.workerSessions.find(row => row.id === f.task.id), desktop.upserts.sessions[0]);
    checkBinding(device.upserts.workerSessions[0], device.upserts.sessions[0]);
    assert.equal(Object.hasOwn(device.upserts.sessions[0], "external"), false);
    revision = desktop.revision;
  }
});

test('real Worker snapshots and incremental reads preserve authoritative cursors, archive membership and revision',async t=>{
 const f=await clientProjectionFixture(t),session=f.addSession('session:chat',{sessionKind:'assistantChat',workerSessionId:null});
 f.seed.upsertTimelineItemProjection(session.id,{id:'answer:1',type:'agentMessage',text:'answer',createdAt:'2026-09-30T10:00:00Z'});
 f.seed.appendSessionEvent({eventId:'event:answer',sessionId:session.id,type:'CodexThreadCompleted',surface:false,payload:{hasAgentMessage:true},createdAt:'2026-09-30T10:00:00Z'});
 const envelope=await f.store.readClientControlPlaneSnapshot({}),row=envelope.state.sessions.find(s=>s.id===session.id);
 assert.equal(envelope.revision,f.seed.stateRevision());assert.equal(row.timelineRevision,f.seed.sessionTimelineRevision(session.id));
 assert.equal(row.lastMessageAt,'2026-09-30T10:00:00Z');assert.ok(row.lastAgentMessageSequence>0);
 assert.deepEqual(await f.store.readClientControlPlaneEntity('session',session.id,{}),row);
 const before=envelope.revision;f.seed.archiveSession(session.id,true);
 const changes=await f.store.readClientControlPlaneChanges(before,{});assert.equal(changes.snapshotRequired,false);assert.deepEqual(changes.deletes.sessions,[session.id]);
 const archived=await f.store.readClientSessionPage({archived:true,limit:50},{});assert.equal(archived.items[0].id,session.id);assert.equal(archived.items[0].timelineRevision,row.timelineRevision);
});

test('history resolves an active logical alias and rejects deleted aliases and archived sessions', async t => {
  const f = await clientProjectionFixture(t);
  const { id } = f.addSession("session:history", {sessionKind: "assistantChat", workerSessionId: null});
  const logical = `logical:${id}`;
  const physical = await f.store.readSessionSync(id, null);
  assert.deepEqual(await f.store.readSessionSync(logical, null, true), { ...physical, canonicalId: id });
  f.seed.db.run("UPDATE logical_sessions SET deleted_at=CURRENT_TIMESTAMP WHERE logical_session_id=?", [logical]);
  await assert.rejects(f.store.readSessionSync(logical, null, true), { code: "SESSION_NOT_AVAILABLE" });
  await assert.rejects(f.store.readSessionSync(id, physical.revision), { code: "SESSION_NOT_AVAILABLE" });
  f.seed.db.run("UPDATE logical_sessions SET deleted_at=NULL WHERE logical_session_id=?", [logical]);
  f.seed.archiveSession(id, true);
  await assert.rejects(f.store.readSessionSync(id, null, true), { code: "SESSION_NOT_AVAILABLE" });
});

test('coalesced change history hydrates the latest entity, and invalid or missing cursors require snapshots',async t=>{
 const f=await clientProjectionFixture(t),session=f.addSession();const before=await f.store.readClientStateRevision();
 f.seed.upsertSession({...session,status:'running'});f.seed.updateWorkerSession(f.task.id,{title:'Latest'});f.seed.upsertSession({...session,status:'complete'});
 const changes=await f.store.readClientControlPlaneChanges(before,{});
 assert.equal(changes.baseRevision,before);assert.equal(changes.upserts.sessions.length,1);assert.equal(changes.upserts.sessions[0].title,'Latest');
 assert.equal((await f.store.readClientControlPlaneChanges(changes.revision,{})).upserts.sessions.length,0);
 assert.equal((await f.store.readClientControlPlaneChanges(changes.revision+1,{})).snapshotRequired,true);
 f.seed.db.run('DELETE FROM state_change_log WHERE revision<?',[changes.revision]);
 assert.equal((await f.store.readClientControlPlaneChanges(before,{})).snapshotRequired,true);
});

test('mailbox and verification facts are coherent and refreshed for every read transaction',async t=>{
 const f=await clientProjectionFixture(t),session=f.addSession(),now=new Date().toISOString(),logical=session.logicalSessionId;
 f.seed.db.run("INSERT INTO session_mailbox_messages(message_id,recipient_session_id,source_type,source_id,body,created_at,updated_at) VALUES('mail:test',?,'system','test','pending',?,?)",[logical,now,now]);
 let facts=(await f.store.readClientReadinessSnapshots([session.id],{}))[0];assert.equal(facts.mailbox.pendingCount,1);assert.equal(facts.mailbox.unreadCount,1);
 f.seed.db.run("UPDATE session_mailbox_messages SET disposition='ignored',read_at=? WHERE message_id='mail:test'",[now]);
 facts=(await f.store.readClientReadinessSnapshots([session.id],{}))[0];assert.deepEqual(facts.mailbox,{pendingCount:0,unreadCount:0});
 f.seed.db.run("INSERT INTO verification_budgets(instruction_id,worker_session_id,session_id,limit_count,enabled,pause_reason,created_at) VALUES('instruction:paused',?,?,1,1,'budget',?)",[f.task.id,logical,now]);
 facts=(await f.store.readClientReadinessSnapshots([session.id],{}))[0];assert.equal(facts.verificationPause.instructionId,'instruction:paused');
 const inventory = new ClientReadAPI(f.store);
 const pause = async () => (await inventory.realtimeSnapshot()).sessions.find(row => row.id === session.id).verificationPause;
 assert.equal((await pause()).instructionId, 'instruction:paused');
 assert.equal((await pause()).instructionId, 'instruction:paused');
 f.seed.db.run("UPDATE verification_budgets SET pause_reason=NULL WHERE instruction_id='instruction:paused'");
 assert.equal((await f.store.readClientReadinessSnapshots([session.id],{}))[0].verificationPause,null);

 assert.equal(await pause(), null);
 const dto=await inventory.realtimeSnapshot();assert.equal(dto.revision,f.seed.stateRevision());assert.doesNotThrow(()=>structuredClone(dto));
});

for(const provider of ['codex-app-server','claude-code','openclacky'])test(`queued user discussion stays admissible while ${provider} initialization waits`,async t=>{
 const f=await clientProjectionFixture(t),session=f.addSession('session:discussion',{provider});
 const registry={descriptors:()=>[{id:provider,displayName:provider}],resolveId:id=>id,decorateSession:(_id,s)=>({...s,actions:{send:{available:false,retryable:true}},capabilities:{canSendImages:true}}),supports:()=>false,get:()=>({})};
 const readiness=createSessionReadinessProjection({store:f.store,agentProviderRegistry:registry,scheduleStateSyncPublish:()=>{},readBindingProbe:()=>null});
 const projection=createControlPlaneProjection({store:f.store,decorateSessionForClient:readiness.decorateSessionForClient});
 const snapshot=await projection.readControlPlaneSnapshotEnvelope(),row=snapshot.state.sessions.find(row=>row.id===session.id);
 assert.equal(row.canSend,true);assert.equal(row.actions.send.available,true);assert.match(row.activityStatus,/preparing/);assert.equal('__clientReadiness'in row,false);
 const before=snapshot.revision;await readiness.setProviderRuntimeReadiness(provider,{state:'ready'});
 const changes=await projection.readControlPlaneChanges(before);assert.ok(changes.revision>before);assert.equal(changes.upserts.sessions[0].readiness,'ready');
});

test('a blocked projection Worker leaves the host responsive and delivers the transaction revision',async t=>{
 const f=await clientProjectionFixture(t);f.addSession();
 const {AsyncCorptieStore}=await import('../src/store/asyncCorptieStore.mjs');
 const port=new AsyncCorptieStore({dbPath:f.seed.dbPath,configPath:f.seed.configPath,dataRoot:f.directory,readConcurrency:1,startupTimeoutMs:10000,
  createWorker: testWorkerAt(new URL('./fixtures/clientProjectionDelayedReadWorker.mjs',import.meta.url))});
 await port.initialize();let ticks=0;const timer=setInterval(()=>ticks++,5);
 try{const snapshot=await port.readClientControlPlaneSnapshot({});assert.equal(snapshot.revision,f.seed.stateRevision());assert.ok(ticks>2);}
 finally{clearInterval(timer);await port.close();}
});

test('queued operation source is read in the snapshot: direct discussion bypasses the Git wait, autonomous mail does not',async t=>{
 const f=await clientProjectionFixture(t),session=f.addSession(),now=new Date().toISOString();
 f.seed.createWorkspace({workspaceId:"workspace:wait",kind:"linkedLocal",ownership:"userManaged",rootPath:"/tmp/client-wait"});
 f.seed.db.run("INSERT INTO git_repositories(repository_id,workspace_id,common_git_dir,discovered_at,last_validated_at) VALUES('repository:wait','workspace:wait','/tmp/client-wait.git',?,?)",[now,now]);
 f.seed.db.run("INSERT INTO git_worktrees(worktree_id,repository_id,path,canonical_path,is_main,availability,inventory_version,observed_at,raw_json) VALUES('tree:wait','repository:wait','/tmp/client-wait','/tmp/client-wait',0,'available','v1',?,'{}')",[now]);
 f.seed.db.run("UPDATE logical_sessions SET repository_id='repository:wait',active_workspace_id='tree:wait' WHERE legacy_session_id=?",[session.id]);
 f.seed.createWorktreeIntegrationJob({id:'job:wait',repositoryId:'repository:wait',status:'running',planFingerprint:'v1',details:{plan:{orchestration:{},reservedWorktreeIds:['tree:wait']}}});
 f.seed.createUserMessageDelivery({deliveryId:'delivery:wait',messageId:'message:wait',sessionId:session.id,
   agentId:f.agent.agentId,text:'waiting',binding:f.seed.getLogicalSessionByLegacySessionId(session.id).activeBinding,
   source:{type:'mailbox_event'},createdAt:now});
 assert.equal(f.seed.getSession(session.id).deliveryStatus,'queued');
 assert.equal((await f.store.readClientReadinessSnapshots([session.id],{}))[0].executionWait.jobId,'job:wait');
 f.seed.updateAgentTask('message:wait',{source:{type:'desktop'}});
 assert.equal((await f.store.readClientReadinessSnapshots([session.id],{}))[0].executionWait,null);
});

test('Worker delta preserves skill deletions, assigned Agent updates and deduplicated Artifact invalidations',async t=>{
 const f=await clientProjectionFixture(t);const before=f.seed.stateRevision(),now=new Date().toISOString();
 f.seed.runInTransaction(()=>{
  const entries=[['skill','skill:gone','delete'],['agent',f.agent.agentId,'upsert'],['artifact','artifact:one','upsert'],['artifact','artifact:one','delete']];
  let revision=before;for(const [type,id,operation]of entries)f.seed.db.run('INSERT INTO state_change_log(revision,entity_type,entity_id,operation,changed_at) VALUES(?,?,?,?,?)',[++revision,type,id,operation,now]);
  f.seed.db.run('UPDATE state_sync_clock SET revision=? WHERE singleton=1',[revision]);
 });
 const changes=await f.store.readClientControlPlaneChanges(before,{});
 assert.deepEqual(changes.deletes.skills,['skill:gone']);assert.equal(changes.upserts.agents[0].agentId,f.agent.agentId);
 assert.deepEqual(changes.artifactInvalidations,['artifact:one']);
});

test("active thread lookup uses the bound provider and skips archived sessions", async t => {
  const f = await clientProjectionFixture(t);
  const active = f.addSession("session:active");
  const archived = f.addSession("session:archived");
  f.seed.db.run("UPDATE sessions SET raw_json=json_set(raw_json,'$.activeTurnId','turn:active') WHERE id IN (?,?)",
    [active.id, archived.id]);
  f.seed.db.run("UPDATE sessions SET archived=1 WHERE id=?", [archived.id]);
  const expected = f.seed.listSessions().filter(session => session.external.provider === "provider:test" && session.external.activeTurnId)
    .map(session => session.external.threadId ?? session.id);
  assert.ok(expected.length);
  assert.deepEqual(await f.store.listProviderActiveThreads("provider:test"), expected);
  assert.equal(await f.store.hasProviderActiveThread("provider:test"), true);
  assert.equal(await f.store.hasProviderActiveThread("other"), false);
});

test("failed conflict cleanup restores the directory row on both streams without restoring history or dispatch", async t => {
  const f = await clientProjectionFixture(t);
  const session = f.addSession(), other = f.addSession("session:other");
  // Imported completed workers have a matching completion authorization.
  f.seed.db.run(`INSERT INTO session_completion_authorizations
    (operation_id,worker_session_id,project_id,source_type,nonce,validated_at)
    VALUES ('completion:merge',?,?,'ui_confirmation','nonce:merge',CURRENT_TIMESTAMP)`,[session.id,f.project.id]);
  f.seed.db.run(`UPDATE logical_sessions SET processing_source='worktree_management', processing_job_id='job:merge',
    title='session:merge', lifecycle_state='done', completion_operation_id='completion:merge'
    WHERE logical_session_id=?`,[session.id]);
  const before = await f.store.readClientStateRevision();
  failedInventory.apply(f.seed.db);
  assert.equal(await f.store.readClientStateRevision(),before);
  const summaries = await f.store.readSessionSyncSummaries(f.project.id, null);
  for (const state of ["deleting", "delete_failed"]) {
    f.seed.markWorkerSessionDeletion(session.id, state);
    const failed = state === "delete_failed";
    const desktop = (await f.store.readClientControlPlaneSnapshot({})).state;
    for (const snapshot of [desktop, await f.store.readClientInventorySnapshot()]) {
      for (const rows of [snapshot.sessions,snapshot.workerSessions]) {
        assert.deepEqual(rows.map(s=>s.id).sort(), failed ? [other.id,session.id].sort() : [other.id]);
        const row = rows.find(s=>s.id===session.id);
        if (failed) {
          assert.equal(row.deletionStatus, state);
          assert.equal(row.sessionPurpose, "temporaryProcessing");
        }
      }
    }
    for (const delta of [await f.store.readClientControlPlaneChanges(before, {}), await f.store.readClientInventoryChanges(before)]) {
      for (const kind of ["sessions", "workerSessions"]) {
        assert.equal(delta.deletes[kind].includes(session.id), !failed, kind);
        assert.equal(delta.upserts[kind].find(s => s.id === session.id)?.deletionStatus, failed ? state : undefined);
      }
    }
    for (const hierarchy of [await f.store.readOwnedSessionHierarchyPage(f.project.id, []),
      await f.store.readOwnedSessionHierarchyPage(f.project.id, [["q","session"]])]) {
      assert.equal(hierarchy.workerSessions.find(row => row.id === session.id)?.deletionStatus, failed ? state : undefined);
    }
    assert.deepEqual((await f.store.readSessionSyncHeads([session.id], [])).sessions, []);
    const changes = await f.store.readSessionSyncSummaries(f.project.id, summaries.revision);
    assert.ok(changes.changes.flatMap(row => row.ops).some(op => op.op === "summary.delete" && op.sessionId === session.id));
    await assert.rejects(f.store.readSessionSync(session.id, null, true), { code: "SESSION_NOT_AVAILABLE" });
    assert.equal(await f.store.readClientStoredSessionDetail(session.id, {}), null);
    assert.equal(await f.store.readClientSessionWorkspaceInventory(session.id), null);
    assert.equal((await f.store.readContextSessionIds()).includes(session.id), false);
    assert.equal((await f.store.readContextMentionTargets()).some(t => t.targetId === session.id), false);
    assert.equal(await f.store.readOrdinaryMessageScope(session.id, false), false);
    assert.equal((await f.store.getWorkerSession(session.id)).deletion_status, state);
    assert.equal((await f.store.getSession(session.id)).deleting, true);
    if (failed) {
      const [row] = await f.store.readSessionCleanupCandidates(f.project.id,[{workerSessionId:session.id}],"","completed","manual");
      assert.equal(row.reason, "DELETE_FAILED");
    }
  }
  const checkpoint = await f.store.readClientStateRevision();
  failedInventory.apply(f.seed.db);
  assert.ok(failedInventory.verify(f.seed.db));
  const resumed = await f.store.readClientInventoryChanges(checkpoint);
  assert.equal(resumed.reset, true);
  assert.equal(resumed.upserts.sessions.find(s=>s.id===session.id).deletionStatus, "delete_failed");
  assert.equal((await f.store.readClientControlPlaneChanges(checkpoint, {})).snapshotRequired, true);
});

test("mobile inventory resumes at the committed revision and removes an archived session", async t => {
  const fixture = await clientProjectionFixture(t);
  const session = fixture.addSession("session:inventory", {sessionKind: "assistantChat", workerSessionId: null});
  const page = await fixture.store.readClientInventoryChanges(null);
  assert.equal(page.reset, true);
  assert.ok(page.upserts.sessions.some(row => row.id === session.id));
  fixture.seed.archiveSession(session.id, true);
  const delta = await fixture.store.readClientInventoryChanges(page.revision);
  assert.equal(delta.reset, false);
  assert.deepEqual(delta.deletes.sessions, [session.id]);
  const unchanged = await fixture.store.readClientInventoryChanges(delta.revision);
  assert.deepEqual(unchanged.upserts, {projects: [], workerSessions: [], sessions: []});
});

test('provider transition records one change without rewriting session rows', async t => {
  const f = await clientProjectionFixture(t);
  const ids = ['session:one','session:two','session:three'];
  for (const id of ids) f.addSession(id, {provider:'test-provider'});
  const before = await f.store.readClientStateRevision();
  await f.store.touchClientProviderReadiness(['test-provider']);
  assert.deepEqual(f.seed.stateChangesAfter(before).map(row => row.entityType), ['providerReadiness']);
  const changes = await f.store.readClientControlPlaneChanges(before);
  assert.deepEqual(changes.upserts.sessions.map(row => row.id).sort(), ids.toSorted());
});

test('repeated read acknowledgement creates no durable worker receipt', async t => {
  const f = await clientProjectionFixture(t);
  const {id} = f.addSession();
  f.seed.appendSessionEvent({eventId:'agent-message',sessionId:id,type:'AgentTurnCompleted',payload:{hasAgentMessage:true}});
  const sequence = f.seed.lastSessionEventSequence(id);
  const count = () => f.seed.selectOne("SELECT COUNT(*) AS n FROM store_write_receipts WHERE method='markSessionMessagesRead'").n;
  const before = count();
  assert.equal((await f.store.markSessionMessagesRead(id, sequence, true)).changed, true);
  assert.equal((await f.store.markSessionMessagesRead(id, sequence, true)).changed, false);
  assert.equal(count(), before + 1);
});

test("project deletion retires its discussion and sends a session deletion to both client directories", async t => {
  const {seed, store, addSession, project, task} = await clientProjectionFixture(t);
  const chat = addSession("session:personal", {sessionKind: "assistantChat", title: "测试_Chat"});
  const discussion = addSession("session:discussion", {sessionKind: "projectChat", title: "测试_Chat"});
  const api = new ClientReadAPI(store);
  const before = await api.realtimeSnapshot();
  assert.deepEqual(before.sessions.map(row => row.id).sort(), [discussion.id, chat.id]);
  const projects = new ProjectApplicationService({store});
  await projects.deleteProject(project.id);
  assert.equal(seed.getSession(discussion.id), null);
  assert.equal(seed.getProject(project.id), null);
  assert.equal(seed.getWorkerSession(task.id), null);
  assert.equal((await store.readSessionErasure(discussion.id)).logicalSessionId, discussion.logicalSessionId);
  const mobile = await store.readClientInventoryChanges(before.revision);
  const desktop = await store.readClientControlPlaneChanges(before.revision, {});
  assert.equal(mobile.reset, false);
  assert.equal(desktop.snapshotRequired, false);
  for (const delta of [mobile, desktop]) {
    assert.deepEqual(delta.deletes.sessions, [discussion.id]);
    assert.deepEqual(delta.deletes.projects, [project.id]);
    assert.deepEqual(delta.upserts.sessions, []);
  }

  const page = await api.list("sessions", new URLSearchParams({limit: "1"}));
  assert.equal(page.hasMore, false);
  for (const rows of [page.items, (await api.realtimeSnapshot()).sessions,
      (await store.readClientInventoryChanges(null)).upserts.sessions,
      (await store.readClientControlPlaneSnapshot({})).state.sessions,
      (await store.readClientSessionPage({limit: 1}, {})).items]) {
    assert.deepEqual(rows.map(row => row.id), [chat.id]);
  }
});

test("mobile inventory includes old discussions, large deltas and deletions without scrolling", async t => {
  const f = await clientProjectionFixture(t);
  const discussion = f.addSession("session:discussion", { sessionKind: "projectChat" });
  const before = await f.store.readClientInventoryChanges(null);
  for (let i = 0; i < 106; i++) f.addSession("session:personal" + i, { sessionKind: "assistantChat" });
  const full = await f.store.readClientInventoryChanges(null);
  assert.equal(full.reset, true);
  assert.equal("cursors" in full, false);
  assert.equal(full.upserts.sessions.length, 107);
  assert.ok(full.upserts.sessions.some(row => row.sessionKind === "projectChat" && row.id === discussion.id));
  const delta = await f.store.readClientInventoryChanges(before.revision);
  assert.equal(delta.reset, false);
  assert.equal(delta.upserts.sessions.length, 106);
  f.seed.archiveSession("session:personal1", true);
  const archive = await f.store.readClientInventoryChanges(full.revision);
  assert.deepEqual(archive.deletes.sessions, ["session:personal1"]);
  const reset = await f.store.readClientInventoryChanges(archive.revision + 100);
  assert.equal(reset.upserts.sessions.length, 106);
  assert.ok(reset.upserts.sessions.some(row => row.id === discussion.id));
});
