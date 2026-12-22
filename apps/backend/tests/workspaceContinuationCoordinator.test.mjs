import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  continuationOperationId,
  WorkspaceContinuationCoordinator
} from "../src/application/workspaceContinuationCoordinator.mjs";

test("a committed transition queues one hidden continuation with a stable idempotency key", async () => {
  const fixture = coordinatorFixture();
  const first = (await fixture.coordinator.enqueueForTransition("transition:one"));
  const second = (await fixture.coordinator.enqueueForTransition("transition:one"));

  assert.equal(first.operationId, continuationOperationId("transition:one"));
  assert.equal(second.operationId, first.operationId);
  assert.equal(fixture.work.size, 1);
  assert.equal(first.localVisibility, "status_only");
  assert.equal(first.source.type, "workspace-continuation");
  assert.equal(first.sessionId, "session:one");
  assert.equal(first.source.productSessionId, "session:one");
  assert.equal(first.source.workerSessionId, "logical:one");
  assert.equal(first.source.bindingId, "binding:next");
  assert.equal(first.source.providerSessionId, "provider:next");
  assert.equal(fixture.transition.continuationState, "queued");
  assert.equal((await fixture.coordinator.assertWorkTarget(first)).logical.activeThreadId, "route:next");
});

test("restart recovery completes an intent whose durable work item already finished", async () => {
  const fixture = coordinatorFixture();
  (await fixture.coordinator.enqueueForTransition("transition:one"));
  fixture.work.get(continuationOperationId("transition:one")).status = "completed";

  (await fixture.coordinator.recover());

  assert.equal(fixture.transition.continuationState, "completed");
});

test("restart recovery requeues a failed continuation for a bounded new delivery attempt", async () => {
  const fixture = coordinatorFixture();
  (await fixture.coordinator.enqueueForTransition("transition:one"));
  const task = fixture.work.get(continuationOperationId("transition:one"));
  task.status = "failed";
  fixture.transition.continuationState = "failed";

  (await fixture.coordinator.recover());

  assert.equal(task.status, "queued");
  assert.equal(fixture.transition.continuationState, "queued");
});

test("restart recovery enriches legacy queued continuation work with the committed target binding", async () => {
  const fixture = coordinatorFixture();
  const id = continuationOperationId("transition:one");
  fixture.work.set(id, {
    operationId: id,
    agentId: "agent:one",
    sessionId: "session:one",
    status: "queued",
    source: {
      type: "workspace-continuation",
      transitionId: "transition:one",
      logicalSessionId: "logical:one",
      routingVersion: 2
    }
  });

  (await fixture.coordinator.recover());

  assert.equal(fixture.work.get(id).source.bindingId, "binding:next");
  assert.equal(fixture.work.get(id).source.productSessionId, "session:one");
  assert.equal((await fixture.coordinator.assertWorkTarget(fixture.work.get(id))).logical.activeThreadId, "route:next");
});

test("restart recovery retires a continuation superseded by a newer route", async () => {
  const fixture = coordinatorFixture();
  const id = continuationOperationId("transition:one");
  (await fixture.coordinator.enqueueForTransition("transition:one"));
  fixture.logical.routingVersion = 3;
  fixture.logical.activeThreadId = "route:newer";

  (await fixture.coordinator.recover());

  assert.equal(fixture.work.get(id).status, "failed");
  assert.equal(fixture.transition.continuationState, "failed");
  assert.match(fixture.transition.continuationError, /does not match its continuation checkpoint/);
});

test("requeued interrupted continuation returns its durable transition to queued", async () => {
  const fixture = coordinatorFixture();
  const task = (await fixture.coordinator.enqueueForTransition("transition:one"));
  task.status = "queued";
  task.targetTurnId = null;
  task.lastError = "Provider restarted.";
  fixture.transition.continuationState = "running";

  (await fixture.coordinator.recordWorkRequeued(task));

  assert.equal(fixture.transition.continuationState, "queued");
  assert.equal(fixture.transition.continuationTurnId, null);
  assert.equal(fixture.transition.continuationError, "Provider restarted.");
});

test("continuation delivery fails closed when the logical route no longer matches", async () => {
  const fixture = coordinatorFixture();
  fixture.logical.routingVersion = 3;
  (await assert.rejects(
    async () => (await fixture.coordinator.enqueueForTransition("transition:one")),
    /does not match its continuation checkpoint/
  ));
  assert.equal(fixture.work.size, 0);
});

test("continuation delivery fails closed when the Task points to another Project Session", async () => {
  const fixture = coordinatorFixture();
  const task = (await fixture.coordinator.enqueueForTransition("transition:one"));
  fixture.ownership.workerSessionId = "logical:replacement";
  (await assert.rejects(
    async () => (await fixture.coordinator.assertWorkTarget(task)),
    /target changed before dispatch/
  ));
});

function coordinatorFixture() {
  const transition = {
    transitionId: "transition:one",
    logicalSessionId: "logical:one",
    sourceRoutingVersion: 1,
    newThreadId: "route:next",
    phase: "committed",
    continuationPrompt: "Continue remaining work.",
    continuationState: "pending",
    updatedAt: "2026-08-08T00:00:00.000Z"
  };
  const logical = {
    logicalSessionId: "logical:one",
    legacySessionId: "session:one",
    activeThreadId: "route:next",
    routingVersion: 2,
    activeBinding: {
      bindingId: "binding:next",
      providerThreadId: "route:next",
      providerSessionId: "provider:next"
    }
  };
  const ownership = {
    logicalSessionId: "logical:one",
    sessionId: "session:one",
    workerSessionId: "logical:one",
    projectId: "work:one",
    agentId: "agent:one"
  };
  const work = new Map();
  const store = {
    getWorkspaceTransition: () => transition,
    getLogicalSession: () => logical,
    assertLogicalProjectSessionBinding: () => ownership,
    getAgentTask: (id) => work.get(id) ?? null,
    listWorkspaceTransitionsAwaitingContinuation: () => [transition],
    updateWorkspaceTransitionContinuation(_id, update) {
      transition.continuationState = update.state;
      transition.continuationTurnId = update.turnId;
      transition.continuationError = update.error;
      return transition;
    },
    updateAgentTask(id, update) {
      Object.assign(work.get(id), update);
      return work.get(id);
    }
  };
  const coordinator = new WorkspaceContinuationCoordinator({
    store:projectWorkspaceTestStore(store),
    resolveAgent: () => ({ agentId: "agent:one" }),
    enqueueWork(item) {
      if (!work.has(item.operationId)) work.set(item.operationId, { ...item, status: "queued" });
      return work.get(item.operationId);
    },
    scheduleDrain() {}
  });
  return { coordinator, logical, ownership, store, transition, work };
}
