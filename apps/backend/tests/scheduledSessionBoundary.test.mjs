import assert from "node:assert/strict";
import test from "node:test";
import { createScheduledSessionBoundary } from "../src/application/scheduledSessionBoundary.mjs";

function fixture() {
  const calls = [];
  const session = { id: "session", projectId: "project" };
  let inserted = true;
  let allowed = true;
  const boundary = createScheduledSessionBoundary({
    store: {
      getSessionReferenceData: id => id === "logical" ? { logical: {logicalSessionId: id, activeBinding: {bindingId: "current"}}, session } : null,
      getLogicalSession: (id) => id === "logical" ? { logicalSessionId: "logical", legacySessionId: "session" } : null,
      getLogicalSessionByLegacySessionId: () => ({ logicalSessionId: "logical" }),
      getSession: () => session,
      async readSessionToolInvocation({evidence}) {
        if (evidence.sessionId !== session.id || evidence.providerBindingId !== "current") throw Object.assign(new Error("stale"), {code:"SESSION_TOOL_SCOPE_REQUIRED"});
        return {metadata:{logicalSessionId:"logical"}};
      },
      enqueueAgentTaskWithResult: input => ({ task: { ...input, operationId: "queued" }, inserted })
    },
    environmentName: "development",
    collaborationCore: { getAgentForSession: () => ({ agentId: "bound" }) },
    canDeliverScheduledMessage: () => allowed,
    registerRuntimeQueuedWork: (...args) => calls.push(["register", ...args]),
    runtimeQueuePosition: () => 2,
    emitEvent: (...args) => calls.push(["event", ...args]),
    scheduleAgentWorkDrain: (...args) => calls.push(["drain", ...args])
  });
  return { boundary, calls, revoke: () => { allowed = false; }, duplicate: () => { inserted = false; } };
}

test("authorization rechecks environment, current binding and device grant", async () => {
  const f = fixture();
  const scope = { logicalSessionId: "logical", environment: "development" };
  await assert.rejects(() => f.boundary.authorizeScheduledSessionTask({
    ...scope, environment: "production", actor: { type: "user", id: "user:local-macos" }
  }), { code: "ENVIRONMENT_MISMATCH" });
  await assert.rejects(() => f.boundary.authorizeScheduledSessionTask({
    ...scope, actor: { type: "agent", id: "other" }
  }), { code: "AUTHORIZATION_REVOKED" });
  const actor = { type: "user", id: "user:paired-device:one" };
  assert.equal((await f.boundary.authorizeScheduledSessionTask({ ...scope, actor })).projectId, "project");
  f.revoke();
  await assert.rejects(() => f.boundary.authorizeScheduledSessionTask({ ...scope, actor }), { code: "AUTHORIZATION_REVOKED" });
});

test("deduplicated deliveries do not register, emit or schedule work again", async () => {
  const f = fixture();
  const input = { sessionId: "session", operationId: "queued",
    source: { automationId: "automation:one", scheduledRunId: "run:one", deliveryId: "delivery" } };
  await assert.rejects(f.boundary.enqueueScheduledSessionWork({ ...input, operationId: input.source.automationId }),
    { code: "AUTOMATION_DELIVERY_RECEIPT_INVALID" });
  assert.deepEqual(f.calls, []);
  await f.boundary.enqueueScheduledSessionWork(input);
  assert.deepEqual(f.calls.map(([name]) => name), ["register", "event", "drain"]);
  assert.deepEqual(f.calls[0], ["register", "session", "queued"]);
  assert.equal(f.calls[1][2].source.automationId, "automation:one");
  assert.deepEqual(f.calls[2], ["drain", "session", null, "queued"]);
  assert.equal(f.calls[1][2].queuePosition, 2);
  f.calls.length = 0;
  f.duplicate();
  assert.equal((await f.boundary.enqueueScheduledSessionWork(input)).inserted, false);
  assert.deepEqual(f.calls, []);
});

test("HTTP identity retains loopback admission and resolves session scope", async () => {
  const f = fixture();
  assert.deepEqual(f.boundary.scheduledSessionHttpActor({
    headers: {}, socket: { remoteAddress: "::1" }
  }), { type: "user", id: "user:local-macos" });
  assert.throws(() => f.boundary.scheduledSessionHttpActor({
    headers: {}, socket: { remoteAddress: "192.0.2.1" }
  }), { code: "ACTOR_REQUIRED" });
  assert.equal(await f.boundary.scheduledSessionHttpLogicalSessionId({
    headers: { "x-corptie-session-id": " logical " }
  }), "logical");
});

test("Session automation uses the transport binding and rejects a different target or retired binding", async () => {
  const {boundary} = fixture();
  const scope = {logicalSessionId:"logical", environment:"development"};
  const request = {headers:{"x-corptie-session-id":"session","x-corptie-provider-binding-id":"current","x-corptie-role-id":"irrelevant"}};
  const actor = await boundary.scheduledSessionHttpActor(request);
  assert.equal(actor.id, "logical");
  assert.equal((await boundary.authorizeScheduledSessionTask({...scope, actor})).projectId, "project");
  await assert.rejects(boundary.authorizeScheduledSessionTask({...scope, actor:{...actor,id:"other"}}), {code:"AUTHORIZATION_REVOKED"});
  await assert.rejects(boundary.authorizeScheduledSessionTask({...scope, actor:{...actor,providerBindingId:"retired"}}), {code:"SESSION_TOOL_SCOPE_REQUIRED"});
  await assert.rejects(boundary.scheduledSessionHttpActor({headers:{"x-corptie-agent-id":"old-role"}}), {code:"SESSION_TOOL_SCOPE_REQUIRED"});
});

test("same-Project scheduling verifies the source binding and returns the target", async () => {
  const checked = [];
  const boundary = createScheduledSessionBoundary({
    environmentName: "development",
    store: {
      getSessionReferenceData: id => ({
        logical: { logicalSessionId: id, activeBinding: { bindingId: "binding:" + id } },
        session: { id: "provider:" + id, projectId: id === "outside" ? "other" : "work", archived: id === "archived" }
      }),
      readSessionToolInvocation: ({ evidence }) => checked.push(evidence)
    }
  });
  const authorize = logicalSessionId => boundary.authorizeScheduledSessionTask({
    actor: { type: "session", id: "source" }, environment: "development", logicalSessionId
  });
  assert.equal((await authorize("peer")).session.id, "provider:peer");
  assert.deepEqual(checked, [{ kind: "session-binding", sessionId: "provider:source", providerBindingId: "binding:source" }]);
  await assert.rejects(authorize("outside"), { code: "AUTHORIZATION_REVOKED" });
  await assert.rejects(authorize("archived"), { code: "AUTHORIZATION_REVOKED" });
});
