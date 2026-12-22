import assert from "node:assert/strict";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";

import { SessionReadRepository } from "../src/store/repositories/sessionReadRepository.mjs";

test("session summary uses the live route even when the saved workspace is missing or stale", () => {
  const reader = new SessionReadRepository({});
  const row = { id: "session:test", projection_logical_session_id: "logical:test",
    projection_active_workspace_id: "wt:current", projection_repository_id: "repo:current",
    projection_bound_cwd: "/current", projection_binding_agent_id: null };
  const expected = { id: "wt:current", repositoryId: "repo:current", path: "/current" };
  assert.deepEqual(reader.rowToSession(row).external.workspace, expected);
  const stale = { ...row, raw_json: JSON.stringify({ workspace: {
    id: "wt:old", repositoryId: "repo:old", branchName: "old-branch", path: "/old"
  } }) };
  assert.deepEqual(reader.rowToSession(stale).external.workspace, expected);
  assert.equal(reader.rowToSession({ ...stale, projection_active_workspace_id: null,
    projection_repository_id: null }).external.workspace, null);
});

test("route creation rolls back partial binding activation and permits retry with the same identity", async () => {
  const store = new CorptieStore({
    dbPath: ":memory:", configPath: "/unused-route-repository-config", manageProcessEnvironment: false
  });
  try {
    await store.initialize({ resolveDataPath: false });
    const input = { logicalSessionId: "logical:test", providerThreadId: "thread:test",
      bindingId: "binding:test", providerSessionId: "thread:test", providerId: "provider:test",
      boundCwd: "/repo", sessionName: "Route Test" };
    const revision = store.stateRevision();
    let notifications = 0;
    store.setStateDirtyListener(() => { notifications += 1; });
    const run = store.db.run;
    const failure = new Error("injected route activation failure");
    store.db.run = function (sql, ...args) {
      if (sql.includes("UPDATE logical_sessions SET active_thread_id")) throw failure;
      return run.call(this, sql, ...args);
    };
    try {
      assert.throws(() => store.createLogicalSessionRoute(input), error => error === failure);
    } finally {
      store.db.run = run;
    }
    assert.equal(store.getLogicalSession(input.logicalSessionId), null);
    assert.equal(store.getProviderThreadBinding(input.providerThreadId), null);
    assert.equal(store.getAgentSessionBinding(input.bindingId), null);
    assert.equal(store.stateRevision(), revision);
    assert.equal(notifications, 0);
    const route = store.createLogicalSessionRoute(input);
    assert.equal(route.activeBinding.bindingId, input.bindingId);
    assert.equal(store.assertLogicalSessionRoute(input.logicalSessionId), true);
    assert.equal(notifications, 1);
    assert.deepEqual(store.getLogicalSessionByProviderSessionId(input.providerId, input.providerSessionId), route);
    assert.deepEqual(store.listActiveProviderSessionIds(input.providerId), [input.providerSessionId]);
    assert.deepEqual(store.selectAll("PRAGMA foreign_key_check"), []);
  } finally {
    await store.close();
  }
});


test("delivery checks retain the same indexed reads and exclude only untouched child instructions", async t => {
  const store = new CorptieStore({dbPath:":memory:",configPath:"/unused-queue-config",manageProcessEnvironment:false});
  t.after(() => store.close());
  await store.initialize({resolveDataPath:false});
  const sessionId = "session:busy", agentId = "agent:busy";
  store.createAgent({id:agentId,name:"Busy"});
  store.upsertSession({id:sessionId,title:"Busy",status:"complete",provider:"test",agentId});
  store.createLogicalSessionRoute({logicalSessionId:"logical:busy",legacySessionId:sessionId,providerId:"test",
    providerThreadId:"thread:busy",bindingId:"b",boundCwd:"/repo",sessionName:"Busy"});
  const statements = [];
  for (const method of ["get","all","run"]) {
    const original = store.db[method].bind(store.db);
    t.mock.method(store.db,method,(sql,...args) => {
      statements.push(sql);
      return original(sql,...args);
    });
  }
  function blocker(deferChildInstructions) {
    statements.length = 0;
    const result = store.getSessionRuntimeBlocker(sessionId,{includeCount:false,deferChildInstructions});
    assert.ok(statements.length <= 3);
    assert.ok(statements.every(sql => /^SELECT /i.test(sql) && !/COUNT\(|JOIN /i.test(sql)));
    return result?.reason;
  }
  assert.equal(blocker(false),undefined);
  const normal = statements.slice();
  assert.equal(blocker(true),undefined);
  assert.equal(statements.length,normal.length);
  for (const query of [...normal,...statements]) {
    const plan = store.selectAll("EXPLAIN QUERY PLAN " + query,[sessionId]);
    assert.ok(plan.some(row=>/SEARCH .* USING .*INDEX .*\(session_id=\?/.test(row.detail)),JSON.stringify(plan));
  }
  const add = (messageId,source) => store.createUserMessageDelivery({sessionId,messageId,
    deliveryId:"mailbox:"+messageId,agentId,text:"Continue",source,
    binding:{bindingId:"b",providerId:"test",providerSessionId:"p",routingVersion:1}});
  const source = {type:"mailbox_event",sourceId:"next",deliveryId:"mailbox:next",mailboxMessageId:"mailbox:next",coordinationPurpose:"child_instruction"};
  add("next",source);
  assert.equal(blocker(true),"UNSETTLED_DELIVERY","orphaned receipt");
  const now = new Date().toISOString();
  store.records.sessionMailbox.insertMessage({messageId:source.mailboxMessageId,recipientSessionId:"logical:busy",sourceType:"background",
    sourceId:"next",body:"Continue",priority:50,intent:"action_required",authorizationJson:"{}",createdAt:now,updatedAt:now});
  store.records.sessionMailbox.setOperation("next",source.mailboxMessageId);
  assert.equal(blocker(false),"UNSETTLED_DELIVERY");
  assert.equal(blocker(true),"UNSETTLED_DELIVERY","missing mailbox authorization");
  const authorize = changes => store.db.run("UPDATE session_mailbox_messages SET authorization_json=?",[
    JSON.stringify({ownerLogicalSessionId:"logical:busy",sourceId:"next",purpose:"child_instruction",...changes})]);
  for (const invalid of [{ownerLogicalSessionId:"logical:other"},{sourceId:"other"},{purpose:"shadow_report"}]) {
    authorize(invalid);
    assert.equal(blocker(true),"UNSETTLED_DELIVERY");
  }
  authorize({});
  assert.equal(blocker(true),undefined);
  store.db.run("UPDATE session_mailbox_messages SET adopted_turn_id='adopted'");
  assert.equal(blocker(true),"UNSETTLED_DELIVERY");
  store.db.run("UPDATE session_mailbox_messages SET adopted_turn_id=NULL");
  store.updateAgentTask("next",{source:{...source,deliveryId:"different"}});
  assert.equal(store.getSessionRuntimeBlocker(sessionId,{deferChildInstructions:true}).count,1);
  store.updateAgentTask("next",{source});
  store.claimAgentTask("next");
  assert.equal(blocker(true),"UNSETTLED_DELIVERY");
  for (const intent of [{runtimeDispatchAttempted:true},{mailboxDispatchAttempted:true},{liveDispatchReserved:true},{batchId:"batch"}]) {
    store.updateAgentTask("next",{status:"queued",startedAt:null,source:{...source,...intent}});
    assert.equal(blocker(true),"UNSETTLED_DELIVERY");
  }
  store.updateAgentTask("next",{source});
  assert.equal(blocker(true),undefined);
  store.db.run("UPDATE message_deliveries SET pending_provider_turn_id='pending'");
  assert.equal(blocker(true),"UNSETTLED_DELIVERY");
  store.db.run("UPDATE message_deliveries SET pending_provider_turn_id=NULL,attempt_count=1");
  assert.equal(blocker(true),"UNSETTLED_DELIVERY");
  store.db.run("UPDATE message_deliveries SET status='completed'");
  assert.equal(blocker(true),"BACKGROUND_OPERATION","a queued operation cannot use an already completed receipt");
  add("user",{type:"desktop",coordinationPurpose:"child_instruction"});
  assert.equal(blocker(true),"UNSETTLED_DELIVERY");
});

test("worktree occupancy ignores message deliveries and their admission project while preserving active turn detection", async () => {
  const store = new CorptieStore({dbPath:":memory:",configPath:"/unused-route-repository-config",manageProcessEnvironment:false});
  try {
    await store.initialize({resolveDataPath:false});
    store.createAgent({id:"agent:busy",name:"Busy",role:"independentContributor"});
    store.upsertSession({id:"session:busy",title:"Busy Session",agent:"Busy",status:"complete",provider:"provider:test"});
    const binding = {bindingId:"binding:busy",providerId:"provider:test",providerSessionId:"thread:busy",routingVersion:1};
    store.createUserMessageDelivery({deliveryId:"delivery:busy",messageId:"message:busy",sessionId:"session:busy",
      binding,agentId:"agent:busy",text:"run"});
    assert.equal(store.getSessionRuntimeBlocker("session:busy",{includeQueued:false}), null,
      "new queued messages must not block the integration that holds them");
    assert.equal(store.getSessionRuntimeBlocker("session:busy",{includeDeliveries:false}),null);
    store.claimAgentTask("message:busy");
    assert.equal(store.getSessionRuntimeBlocker("session:busy",{includeDeliveries:false}),null);
    assert.deepEqual(store.getSessionRuntimeBlocker("session:busy",{includeQueued:false}), {reason:"BACKGROUND_OPERATION"},
      "claimed project blocks Git even before Provider acknowledgement");
    // An acknowledged-but-running Provider turn makes the Delivery active.
    store.updateMessageDelivery("delivery:busy",{status:"processing",providerTurnId:"turn:busy"});
    // Finish the admission queue operation; the remaining blocker is the Delivery.
    store.db.run("UPDATE agent_operations SET status='completed' WHERE session_id=?",["session:busy"]);
    assert.equal(store.hasUnsettledSessionRuntimeWork("session:busy"),true);
    assert.deepEqual(store.getSessionRuntimeBlocker("session:busy"),{reason:"UNSETTLED_DELIVERY",count:1});
    assert.equal(store.getSessionRuntimeBlocker("session:busy",{includeDeliveries:false}),null);
    store.upsertSessionTurn({sessionId:"session:busy",bindingId:binding.bindingId,routingVersion:1,turnId:"turn:busy",executionStatus:"blocked"});
    assert.equal(store.getSessionRuntimeBlocker("session:busy").reason,"WAITING_APPROVAL");
    assert.equal(store.getSessionRuntimeBlocker("session:busy",{includeDeliveries:false}).reason,"WAITING_APPROVAL");
    store.upsertSessionTurn({sessionId:"session:busy",bindingId:binding.bindingId,routingVersion:1,turnId:"turn:busy",executionStatus:"completed"});
    store.settleMessageDeliveryFromTurn("delivery:busy");
    assert.equal(store.hasUnsettledSessionRuntimeWork("session:busy"),false);
    // B3: a receipt-missing delivery settles as `failed` and never reopens as
    // an unsettled blocker for a Session whose Turns are all settled.
    store.updateMessageDelivery("delivery:busy",{status:"processing",lastError:null});
    store.updateMessageDelivery("delivery:busy",{status:"failed",lastError:"PROVIDER_RECEIPT_MISSING"});
    assert.equal(store.hasUnsettledSessionRuntimeWork("session:busy"),false,
      "a failed delivery alone must not block Worktree sync");
    // SQLite may prefer the Provider turn index for the same session_id prefix.
    // Check the dedicated session index independently of the actual plans above.
    const columns = store.selectAll("PRAGMA index_info(idx_message_deliveries_session)");
    assert.deepEqual(columns.map(c=>c.name),["session_id","created_at"]);
  } finally { await store.close(); }
});

async function workerRoutes(t) {
  const store=new CorptieStore({dbPath:":memory:",configPath:"/unused-routes",manageProcessEnvironment:false});
  t.after(()=>store.close());
  await store.initialize({resolveDataPath:false});
  const agent=store.createAgent({name:"Worker"});
  const project=store.createProject({name:"Route",contributorAgentIds:[agent.agentId]});
  const reserve=(name,parent=null)=>{
    const worker=store.createWorkerSession({id:"session:"+name,projectId:project.id,title:name,
      parentWorkerSessionId:parent?.logicalSessionId ?? null,mainAgentId:agent.agentId});
    const projection=store.createSession({id:"public:"+name,workerSessionId:worker.id,
      projectId:project.id,agentId:agent.agentId,provider:"test",status:"idle"});
    return {logicalSessionId:worker.id,legacySessionId:projection.id,providerThreadId:"native:"+name,
      projectId:project.id,sessionKind:"worker",providerId:"test",boundCwd:"/workspace"};
  };
  return {store,project,reserve};
}

test("binding a reserved child preserves the logical edge and rejects a different scope or a second identity", async t => {
  const {store,project,reserve}=await workerRoutes(t);
  const parent=reserve("Parent"), child=reserve("Child",parent);
  const original=store.getWorkerSession(child.logicalSessionId);
  assert.throws(()=>store.assertLogicalProjectSessionBinding(child.logicalSessionId),{code:"PROJECT_SESSION_BINDING_INVALID"});
  for (const change of [
    {logicalSessionId:"session:other"}, {projectId:"work:other"}, {parentLogicalSessionId:"session:other"},
    {agentId:"agent:other"}, {workerSessionId:parent.logicalSessionId}, {parentLogicalSessionId:null},
    {sessionKind:"projectChat"}, {legacySessionId:parent.legacySessionId}
  ]) {
    assert.throws(()=>store.createLogicalSessionRoute({...child,...change}),{code:"SESSION_BINDING_CHANGED"});
    assert.equal(store.getProviderThreadBinding(child.providerThreadId),null);
    assert.deepEqual(store.getWorkerSession(child.logicalSessionId),original);
  }
  const route=store.createLogicalSessionRoute({...child,title:"Provider",parentLogicalSessionId:parent.logicalSessionId});
  assert.equal(route.title,"Child");
  assert.equal(route.parentLogicalSessionId,parent.logicalSessionId);
  assert.equal(route.legacySessionId,child.legacySessionId);
  assert.equal(route.activeThreadId,child.providerThreadId);
  assert.equal(route.activeBinding.logicalSessionId,child.logicalSessionId);
  assert.equal(store.getLogicalSessionByProviderSessionId("test",child.providerThreadId).logicalSessionId,child.logicalSessionId);
  assert.equal(store.assertLogicalProjectSessionBinding(child.logicalSessionId).workerSessionId,child.logicalSessionId);
  assert.throws(()=>store.createLogicalSessionRoute({...child,providerThreadId:"native:duplicate"}),{code:"SESSION_BINDING_CHANGED"});
  assert.equal(store.getProviderThreadBinding("native:duplicate"),null);
  assert.equal(store.listWorkerSessionsByProject(project.id).length,2);
  assert.throws(()=>store.setWorkerSessionArchived(child.logicalSessionId,true,{
    logicalSessionId:parent.logicalSessionId,historicalSessionId:child.legacySessionId,routingVersion:1
  }),{code:"SESSION_BINDING_CHANGED"});
  assert.throws(()=>store.setWorkerSessionArchived(child.logicalSessionId,true,{
    logicalSessionId:child.logicalSessionId,historicalSessionId:child.legacySessionId,routingVersion:2
  }),{code:"SESSION_BINDING_CHANGED"});
  assert.equal(store.getSession(child.legacySessionId).archived,false);
  store.db.run("UPDATE logical_sessions SET transition_state='sessionRecovery' WHERE logical_session_id=?",[child.logicalSessionId]);
  assert.throws(()=>store.setWorkerSessionArchived(child.logicalSessionId,true),{code:"SESSION_BINDING_CHANGED"});
  assert.equal(store.getSession(child.legacySessionId).canSend,false);
});

test("only explicit coordination records delegate a shadow, and aliases do not expose shadow routes", async t => {
  const {store,project,reserve}=await workerRoutes(t);
  const main=reserve("Main"), summary=reserve("Summary"), request=reserve("Request");
  for (const input of [main,summary,request]) store.createLogicalSessionRoute(input);
  const owner=main.logicalSessionId;
  store.db.run(`INSERT INTO coordination_shadow_sessions
    (main_session_id,parent_worker_session_id,shadow_session_id,state,scope_json,created_at,updated_at)
    VALUES (?,?,?,'ready','{}','01','01')`,[owner,owner,summary.logicalSessionId]);
  store.db.run(`INSERT INTO coordination_requests
    (request_id,main_session_id,parent_worker_session_id,message_id,shadow_session_id,status,created_at,updated_at)
    VALUES ('request',?,?,'message',?,'running','01','01')`,[owner,owner,request.logicalSessionId]);
  for (const shadow of [summary,request]) {
    const session=store.getSession(shadow.legacySessionId);
    assert.equal(session.logicalSessionId,shadow.logicalSessionId);
    assert.equal(session.id,shadow.legacySessionId);
    assert.equal(session.workerSessionId,owner);
    assert.equal(session.shadowOwnerSessionId,owner);
    assert.equal(session.sessionPurpose,"coordinationShadow");
    assert.equal(store.getWorkerSession(shadow.logicalSessionId),null);
    assert.equal(store.getWorkerSessionBySessionId(shadow.legacySessionId),null);
    assert.equal(store.getSessionOwnership(shadow.logicalSessionId).isCurrentWorker,0);
    assert.deepEqual(store.findLogicalSessionsByName(session.title),[]);
    assert.equal(store.assertLogicalProjectSessionBinding(shadow.logicalSessionId).workerSessionId,owner);
    assert.throws(()=>store.updateWorkerSession(owner,{title:"Spoof",titleSessionId:shadow.legacySessionId}),
      {code:"TASK_SESSION_REQUIRED"});
    assert.throws(()=>store.createWorkerSession({projectId:project.id,title:"Spoof",parentWorkerSessionId:shadow.logicalSessionId}),
      {code:"TASK_PARENT_UNAVAILABLE"});
  }
  assert.deepEqual(store.listWorkerSessionsByProject(project.id).map(row=>row.id),[owner]);
  assert.deepEqual(store.listSessionPage({workerSessionId:owner}).items.map(row=>row.id),[main.legacySessionId]);
  assert.deepEqual(store.listWorkerSessionHierarchyPage({projectId:project.id}).items.map(row=>row.id),[owner]);
  assert.deepEqual(new Set(store.listSessionsByWorkerSession(owner).map(row=>row.logicalSessionId)),
    new Set([owner,summary.logicalSessionId,request.logicalSessionId]));
  assert.equal(store.getSession(main.legacySessionId).runningRequestShadowCount,1);
  store.db.run("UPDATE coordination_requests SET status='completed' WHERE request_id='request'");
  assert.throws(()=>store.assertLogicalProjectSessionBinding(request.logicalSessionId),{code:"COORDINATION_DELEGATION_UNAVAILABLE"});
  assert.equal(store.getWorkerSession(request.logicalSessionId),null);
  store.db.run("UPDATE coordination_shadow_sessions SET parent_worker_session_id=? WHERE main_session_id=?",
    [request.logicalSessionId,owner]);
  const detached=store.getSession(summary.legacySessionId);
  assert.equal(detached.workerSessionId,null);
  assert.equal(detached.shadowOwnerSessionId,null);
  assert.equal(detached.sessionPurpose,"coordinationShadow");
  assert.throws(()=>store.assertLogicalProjectSessionBinding(summary.logicalSessionId),{code:"COORDINATION_DELEGATION_UNAVAILABLE"});
  assert.equal(store.getWorkerSession(owner).legacy_session_id,main.legacySessionId);
});

test("channel aliases use canonical titles and do not silently select between matching workers",async t=>{
  const {store,reserve}=await workerRoutes(t);
  const first=reserve("First"), second=reserve("Second");
  store.createLogicalSessionRoute(first);
  store.createLogicalSessionRoute(second);
  assert.equal(store.getLogicalSessionByName("@First").logicalSessionId,first.logicalSessionId);
  store.updateWorkerSession(second.logicalSessionId,{title:"First"});
  assert.equal(store.getLogicalSessionByName("@First"),null);
  assert.deepEqual(new Set(store.findLogicalSessionsByName("First").map(row=>row.logicalSessionId)),
    new Set([first.logicalSessionId,second.logicalSessionId]));
});
