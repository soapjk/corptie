import assert from "node:assert/strict";
import test from "node:test";
import { createWorkerSessionCommands } from "../src/application/sessionTaskCommands.mjs";

function fixture() {
  const calls = [];
  const task = { id: "logical", title: "Current", project_id:"project", revision: 3, ownership_revision: 4,
    hierarchy_revision: 5, delivery_revision: 6, lifecycle_state:"in_progress" };
  const session = { id: "session", agentId: "agent", workerSessionId: task.id };
  const commands = createWorkerSessionCommands({
    store: {
      readBoundWorkerSessionForActor: async (agentId, scope) => {
        if (!scope.sessionId) throw Object.assign(new Error('scope'), { code: 'SESSION_SCOPE_REQUIRED' });
        if (agentId !== 'agent') throw Object.assign(new Error('actor'), { code: 'SESSION_ACTOR_MISMATCH' });
        if (scope.workerSessionId && scope.workerSessionId !== 'logical') throw Object.assign(new Error('task'), { code: 'TASK_SESSION_MISMATCH' });
        return { sessionId: session.id, task, expectedExecution: {
          sessionId: session.id, logicalSessionId: "logical", bindingId: "current", routingVersion: 1, agentId
        } };
      },
    },
    projectService: {
      recordAcceptanceAssessment: async (id, input) => { calls.push(['acceptance', id, input]); return task; }
    },
    presentWorkerSessionForClient: () => assert.fail("must not re-read the client projection")
  });
  return { calls, commands, session };
}

test("bound-task reads and acceptance require the authenticated session and matching task", async () => {
  const f = fixture();
  await assert.rejects(() => f.commands.getBoundWorkerSessionForAgent("agent"), { code: "SESSION_SCOPE_REQUIRED" });
  await assert.rejects(() => f.commands.getBoundWorkerSessionForAgent("other", {}, { sessionId: "session" }), { code: "SESSION_ACTOR_MISMATCH" });
  await assert.rejects(() => f.commands.getBoundWorkerSessionForAgent("agent", {}, {
    sessionId: "session", workerSessionId: "other"
  }), { code: "TASK_SESSION_MISMATCH" });
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await f.commands.getBoundWorkerSessionForAgent("agent", {}, { sessionId: "logical" }), {
    workerSessionId:"logical", parentWorkerSessionId:null, logicalSessionId:"logical", projectId:"project", title:"Current",
    revision:3, ownershipRevision:4, hierarchyRevision:5, bindingRevision:6, acceptanceAssessment:null
  });
});

test("acceptance records the resolved session, never a caller-supplied source identity", async () => {
  const f = fixture();
  const results = [{ verdict: "passed" }];
  await f.commands.reportWorkerSessionAcceptanceForAgent("agent", { results, sourceSessionId: "other" }, { sessionId: "logical" });
  assert.deepEqual(f.calls, [["acceptance", "logical", { sourceSessionId: "session", expectedExecution: {
    sessionId: "session", logicalSessionId: "logical", bindingId: "current", routingVersion: 1, agentId: "agent"
  }, results }]]);
});

test("the Session gateway has no revision or completion command", () => {
  assert.deepEqual(Object.keys(fixture().commands).sort(),
    ["captureWorkerSessionIntegrationForAgent", "getBoundWorkerSessionForAgent", "reportWorkerSessionAcceptanceForAgent"]);
});
