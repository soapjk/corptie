import assert from "node:assert/strict";
import test from "node:test";
import { createSessionTaskCommands } from "../src/application/sessionTaskCommands.mjs";

function fixture() {
  const calls = [];
  const task = { id: "task" };
  const session = { id: "session", agentId: "agent", taskId: task.id };
  const commands = createSessionTaskCommands({
    store: {
      readBoundTaskForActor: async (agentId, scope) => {
        if (!scope.sessionId) throw Object.assign(new Error('scope'), { code: 'SESSION_SCOPE_REQUIRED' });
        if (agentId !== 'agent') throw Object.assign(new Error('actor'), { code: 'SESSION_ACTOR_MISMATCH' });
        if (scope.taskId && scope.taskId !== 'task') throw Object.assign(new Error('task'), { code: 'TASK_SESSION_MISMATCH' });
        return { sessionId: session.id, task, expectedExecution: {
          sessionId: session.id, logicalSessionId: "logical", bindingId: "current", routingVersion: 1, agentId
        } };
      },
      reviseBoundTaskForActor: async (agentId, input, scope) => {
        if (!input.sourceMessageId) throw Object.assign(new Error('source'), { code: 'TASK_REVISION_SOURCE_REQUIRED' });
        calls.push(['revise-command', agentId, input, scope]);
        return { task, snapshot: { id: 'snapshot' } };
      }
    },
    projectService: {
      recordAcceptanceAssessment: async (id, input) => { calls.push(['acceptance', id, input]); return task; }
    },
    taskCompletionService: {
      completeFromSession: (input, metadata) => {
        calls.push(["complete", input, metadata]);
        return { task, operation: { id: "operation" }, idempotentReplay: true };
      }
    },
    presentTaskForClient: (value) => ({ ...value, presented: true })
  });
  return { calls, commands, session };
}

test("bound-task reads and acceptance require the authenticated session and matching task", async () => {
  const f = fixture();
  await assert.rejects(() => f.commands.getBoundTaskForAgent("agent"), { code: "SESSION_SCOPE_REQUIRED" });
  await assert.rejects(() => f.commands.getBoundTaskForAgent("other", {}, { sessionId: "session" }), { code: "SESSION_ACTOR_MISMATCH" });
  await assert.rejects(() => f.commands.getBoundTaskForAgent("agent", {}, {
    sessionId: "session", taskId: "other"
  }), { code: "TASK_SESSION_MISMATCH" });
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await f.commands.getBoundTaskForAgent("agent", {}, { sessionId: "logical" }), {
    id: "task", presented: true
  });
});

test("acceptance records the resolved session, never a caller-supplied source identity", async () => {
  const f = fixture();
  const results = [{ verdict: "passed" }];
  await f.commands.reportTaskAcceptanceForAgent("agent", { results, sourceSessionId: "other" }, { sessionId: "logical" });
  assert.deepEqual(f.calls, [["acceptance", "task", { sourceSessionId: "session", expectedExecution: {
    sessionId: "session", logicalSessionId: "logical", bindingId: "current", routingVersion: 1, agentId: "agent"
  }, results }]]);
});

test("revision requires direct user provenance and binds its creator to the session", async () => {
  const f = fixture();
  await assert.rejects(() => f.commands.reviseTaskForSession("agent", {}, { sessionId: "session" }), {
    code: "TASK_REVISION_SOURCE_REQUIRED"
  });
  const result = await f.commands.reviseTaskForSession("agent", {
    sourceMessageId: "user:one", createdBySessionId: "other"
  }, { sessionId: "logical", taskId: "task" });
  assert.equal(f.calls[0][0], "revise-command");
  assert.equal(f.calls[0][3].sessionId, "logical");
  assert.equal(result.task.presented, true);
  assert.deepEqual(result.snapshot, { id: "snapshot" });
});

test("completion requires logical scope and preserves operation receipts and replay status", async () => {
  const f = fixture();
  await assert.rejects(() => f.commands.completeTaskForSession("agent", {}, { sessionId: "session" }), {
    code: "SESSION_SCOPE_REQUIRED"
  });
  const result = await f.commands.completeTaskForSession("agent", { targetTaskId: "task" }, {
    sessionId: " logical ", logicalSessionId: " logical ", taskId: "task", turnId: "turn", agentId: "forged"
  });
  assert.deepEqual(f.calls[0][2], {
    sessionId: "session", logicalSessionId: "logical", taskId: "task", agentId: "agent",
    bindingId: "current", routingVersion: 1, turnId: "turn"
  });
  assert.deepEqual(result, { task: { id: "task", presented: true }, operation: { id: "operation" }, idempotentReplay: true });
});
