import test from "node:test";
import assert from "node:assert/strict";
import { OrdinarySendPolicy } from "../src/store/ordinarySendPolicy.mjs";

test("overlapping restrictions settle independently and resource IDs are typed", () => {
  const policy = new OrdinarySendPolicy();
  const ref = {sessionId:"s", logicalSessionId:"l", metadata:{session:{agentId:"a", workerSessionId:"l"}}};
  const sibling = {sessionId:"s2", logicalSessionId:"s", metadata:{session:{agentId:"a"}}};
  const archive = policy.begin("archiveSession", ["s"]);
  const change = policy.begin("updateSessionAbilities", [ref, {}]);
  assert.throws(() => policy.assertAllowed(ref), {code:"SESSION_NOT_AVAILABLE"});
  assert.doesNotThrow(() => policy.assertAllowed(sibling));
  archive();
  assert.throws(() => policy.assertAllowed(ref), {code:"SESSION_BUSY"});
  change();
  assert.doesNotThrow(() => policy.assertAllowed(ref));
  assert.equal(policy.epoch(sibling), 0);
});

test("delegated Sessions share the owner's restrictions and cancellation targets the exact request", () => {
  const policy = new OrdinarySendPolicy();
  const delegated = requestId => ({sessionId:requestId, preparedMessagePolicy:{
    delegation:{requestId,mainSessionId:"owner",ownerSessionId:"physical-owner"}}});
  const cancel = policy.begin("coordinationRequestCancel", ["owner", "first"]);
  assert.throws(() => policy.assertAllowed(delegated("first")), {code:"SESSION_BUSY"});
  assert.doesNotThrow(() => policy.assertAllowed(delegated("second")));
  cancel();
  const archive = policy.begin("archiveSession", ["physical-owner"]);
  assert.throws(() => policy.assertAllowed(delegated("second")), {code:"SESSION_NOT_AVAILABLE"});
  archive();
});

test("a late preparation cannot publish a policy read before a relevant commit", async () => {
  const policy = new OrdinarySendPolicy();
  const load = async () => {
    policy.observe(["logical_sessions"]);
    return {sessionId:"s",ordinaryScopeEpoch:0,ordinaryDispatch:{epoch:0}};
  };
  const valid = await policy.prepare(load);
  policy.committed("createProject", ["projects"]);
  assert.equal(policy.epoch(valid), valid.ordinaryScopeEpoch);
  const late = policy.prepare(load);
  policy.committed("createWorkerSession", ["logical_sessions"]);
  await assert.rejects(late, {code:"SESSION_BUSY", dispatchState:"not_sent"});
  assert.notEqual(policy.epoch(valid), valid.ordinaryScopeEpoch);
});

test("context refresh and authorization revocation have distinct effects after admission", () => {
  const policy = new OrdinarySendPolicy();
  const ref = {sessionId:"s", ordinaryTables:["agent_operations","mcp_server_registry"]};
  const start = policy.dispatchEpoch(ref);
  policy.committed("executionChecklistContinuationReconcile", ["agent_operations"]);
  assert.notEqual(policy.epoch(ref), start);
  assert.equal(policy.dispatchEpoch(ref), start);
  const settle = policy.begin("archiveSession", ["s"]);
  assert.equal(policy.dispatchEpoch(ref), null);
  settle();
  const archived = policy.dispatchEpoch(ref);
  assert.notEqual(archived, start);
  policy.committed("mcpRemove", ["mcp_server_registry"]);
  assert.notEqual(policy.dispatchEpoch(ref), archived);
});
