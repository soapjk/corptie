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


test("worktree occupancy ignores message deliveries and their admission project while preserving active turn detection", async () => {
  const store = new CorptieStore({dbPath:":memory:",configPath:"/unused-route-repository-config",manageProcessEnvironment:false});
  try {
    await store.initialize({resolveDataPath:false});
    store.createAgent({id:"agent:busy",name:"Busy",role:"independentContributor"});
    store.upsertSession({id:"session:busy",title:"Busy Session",agent:"Busy",status:"complete",provider:"provider:test"});
    const binding = {bindingId:"binding:busy",providerId:"provider:test",providerSessionId:"thread:busy",routingVersion:1};
    const created = store.createUserMessageDelivery({deliveryId:"delivery:busy",messageId:"message:busy",sessionId:"session:busy",
      binding,agentId:"agent:busy",text:"run"});
    assert.equal(store.getSessionRuntimeBlocker("session:busy",{includeQueued:false}), null,
      "new queued messages must not block the integration that holds them");
    assert.equal(store.getSessionRuntimeBlocker("session:busy",{includeDeliveries:false}),null);
    store.claimAgentTask(created.task.taskId);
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
    const plans = store.selectAll("EXPLAIN QUERY PLAN SELECT 1 FROM message_deliveries WHERE session_id=? AND status IN ('queued','processing') LIMIT 1",["session:busy"]);
    assert.ok(plans.some(row=>row.detail.includes("idx_message_deliveries_session")),JSON.stringify(plans));
  } finally { await store.close(); }
});
