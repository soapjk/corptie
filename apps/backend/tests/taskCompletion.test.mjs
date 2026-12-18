import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHostToolCatalog } from "../src/application/hostToolCatalogComposition.mjs";
import { createSessionTaskCommands } from "../src/application/sessionTaskCommands.mjs";
import { createAsyncSessionToolContextResolver } from "../src/application/sessionToolScope.mjs";
import { ToolHostService } from "../src/application/toolHostService.mjs";
import { CollaborationCore } from "../src/collaboration/collaborationCore.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { presentTaskAcceptance } from "../src/application/taskAcceptance.mjs";
import { TaskCompletionService } from "../src/application/taskCompletionService.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-task-completion-"));
  const dbPath = join(directory, "db.sqlite");
  const configPath = join(directory, "config.json");
  const store = new CorptieStore({ dbPath, configPath });
  await store.initialize();
  const entities = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
  const agent = store.createAgent({
    id: "agent:completion-fixture", name: "Completion Fixture", role: "independentContributor"
  });
  const project = (await entities.createProject({
    id: "work:completion", name: "Completion", contributorAgentIds: [agent.agentId]
  }));
  const task = (await entities.createTask({
    id: "task:completion", projectId: project.id,
    title: "Ship_completion_authorization", lifecycleState: "in_progress"
  }));
  return { directory, dbPath, configPath, store, entities, agent, project, task };
}

function uiIntentInput(task, suffix = "one") {
  return {
    requestId: `intent-request:${suffix}`,
    interactionId: `interaction:${suffix}`,
    uiSurface: "task_completion_confirmation",
    displayedTaskId: task.id,
    displayedTaskTitle: task.title,
    displayedAcceptanceStatus: "passed"
  };
}

test("macOS direct intent is target-bound, one-time, audited, and idempotently retryable", async () => {
  const f = await fixture();
  try {
    const service = new TaskCompletionService({ store: projectWorkspaceTestStore(f.store) });
    const receipt = await service.issueMacOSIntent(
      f.task.id, uiIntentInput(f.task), { type: "user", id: "user:local-macos" }
    );
    const request = {
      intentToken: receipt.intentToken,
      requestId: "intent-request:one",
      idempotencyKey: "complete:one"
    };
    const first = await service.completeFromMacOS(f.task.id, request);
    const replay = await service.completeFromMacOS(f.task.id, request);
    assert.equal(first.task.lifecycle_state, "done");
    assert.equal(first.operation.sourceType, "direct_macos_ui_action");
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.operation.operationId, first.operation.operationId);
    assert.equal(f.store.listTaskCompletionOperations(f.task.id).length, 1);
    assert.throws(
      () => f.store.db.run("UPDATE task_completion_operations SET result='rejected' WHERE operation_id=?", [first.operation.operationId]),
      /TASK_COMPLETION_AUDIT_IMMUTABLE/
    );
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("ordinary PATCH semantics and direct Store updates cannot complete", async () => {
  const f = await fixture();
  try {
    (await assert.rejects(
      async () => (await f.entities.updateTask(f.task.id, { lifecycleState: "done" })),
      (error) => error.code === "TASK_COMPLETION_INTENT_REQUIRED"
    ));
    assert.throws(
      () => f.store.updateTask(f.task.id, { lifecycleState: "done" }),
      (error) => error.code === "TASK_COMPLETION_INTENT_REQUIRED"
    );
    await assert.rejects(
      () => new TaskCompletionService({ store: projectWorkspaceTestStore(f.store) }).completeFromMacOS(f.task.id, {
        requestId: "missing-token-request", idempotencyKey: "missing-token-idempotency"
      }),
      (error) => error.code === "COMPLETION_INTENT_REQUIRED"
    );
    assert.equal(f.store.getTask(f.task.id).lifecycle_state, "in_progress");
    const rejected = f.store.listTaskCompletionOperations(f.task.id);
    assert.equal(rejected.length, 3);
    assert.ok(rejected.every((entry) => entry.result === "rejected"));
    assert.deepEqual(
      new Set(rejected.map((entry) => entry.callSurface)),
      new Set(["store.updateTask", "macos_completion_http"])
    );
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("stale UI snapshots, cross-target receipts, expiration, and nonce replay fail closed with audit", async () => {
  const f = await fixture();
  try {
    const other = (await f.entities.createTask({
      id: "task:other", projectId: f.project.id, title: "Other_target", lifecycleState: "in_progress"
    }));
    const service = new TaskCompletionService({ store: projectWorkspaceTestStore(f.store) });
    await service.issueMacOSIntent(f.task.id, { ...uiIntentInput(f.task, "renamed"), displayedTaskTitle: "Old title" },
      { type: "user", id: "user:local-macos" });
    await assert.rejects(
      () => service.issueMacOSIntent(f.task.id, {
        ...uiIntentInput(f.task, "stale"), displayedTaskId: other.id
      }, { type: "user", id: "user:local-macos" }),
      (error) => error.code === "UI_TARGET_SNAPSHOT_MISMATCH"
    );
    const receipt = await service.issueMacOSIntent(
      f.task.id, uiIntentInput(f.task, "cross"), { type: "user", id: "user:local-macos" }
    );
    await assert.rejects(
      () => service.completeFromMacOS(other.id, {
        intentToken: receipt.intentToken, requestId: "intent-request:cross", idempotencyKey: "cross-target"
      }),
      (error) => error.code === "COMPLETION_INTENT_TARGET_MISMATCH"
    );
    const expiring = new TaskCompletionService({
      store: projectWorkspaceTestStore(f.store), uiTtlMs: 1, now: () => new Date("2026-08-29T00:00:00.000Z")
    });
    const expired = await expiring.issueMacOSIntent(
      f.task.id, uiIntentInput(f.task, "expired"), { type: "user", id: "user:local-macos" }
    );
    const later = new TaskCompletionService({ store: projectWorkspaceTestStore(f.store), now: () => new Date("2026-08-29T00:00:01.000Z") });
    await assert.rejects(
      () => later.completeFromMacOS(f.task.id, {
        intentToken: expired.intentToken, requestId: "intent-request:expired", idempotencyKey: "expired"
      }),
      (error) => error.code === "COMPLETION_INTENT_EXPIRED"
    );
    const errors = [
      ...f.store.listTaskCompletionOperations(f.task.id),
      ...f.store.listTaskCompletionOperations(other.id)
    ]
      .filter((entry) => entry.result === "rejected").map((entry) => entry.errorCode);
    assert.deepEqual(new Set(errors), new Set(["COMPLETION_INTENT_TARGET_MISMATCH", "COMPLETION_INTENT_EXPIRED"]));
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("UI receipt survives restart and concurrent distinct operations produce at most one success", async () => {
  const f = await fixture();
  let store = f.store;
  try {
    const receipt = await new TaskCompletionService({ store:projectWorkspaceTestStore(store) }).issueMacOSIntent(
      f.task.id, uiIntentInput(f.task, "restart"), { type: "user", id: "user:local-macos" }
    );
    await store.close();
    store = new CorptieStore({ dbPath: f.dbPath, configPath: f.configPath });
    await store.initialize();
    const service = new TaskCompletionService({ store:projectWorkspaceTestStore(store) });
    const attempts = await Promise.all(["race:a", "race:b"].map(async (idempotencyKey) => {
      try {
        return (await service.completeFromMacOS(f.task.id, {
          intentToken: receipt.intentToken, requestId: "intent-request:restart", idempotencyKey
        })).operation.result;
      } catch (error) {
        return error.code;
      }
    }));
    assert.equal(attempts.filter((value) => value === "succeeded").length, 1);
    assert.equal(store.getTask(f.task.id).lifecycle_state, "done");
  } finally {
    await store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("completion transaction rolls back receipt consumption and status when audit persistence fails", async () => {
  const f = await fixture();
  try {
    const service = new TaskCompletionService({ store: projectWorkspaceTestStore(f.store) });
    const receipt = await service.issueMacOSIntent(
      f.task.id, uiIntentInput(f.task, "rollback"), { type: "user", id: "user:local-macos" }
    );
    // The worker writes through a separate connection to this fixture database.
    f.store.db.run(`CREATE TRIGGER reject_completion_audit
      BEFORE INSERT ON task_completion_operations
      BEGIN SELECT RAISE(ABORT, 'simulated audit persistence failure'); END`);
    await assert.rejects(() => service.completeFromMacOS(f.task.id, {
      intentToken: receipt.intentToken,
      requestId: "intent-request:rollback",
      idempotencyKey: "complete:rollback"
    }), /simulated audit persistence failure/);
    assert.equal(f.store.getTask(f.task.id).lifecycle_state, "in_progress");
    assert.equal(f.store.getTaskCompletionIntent(receipt.receiptId).consumedOperationId, null);
    f.store.db.run("DROP TRIGGER reject_completion_audit");
    const recovered = await service.completeFromMacOS(f.task.id, {
      intentToken: receipt.intentToken,
      requestId: "intent-request:rollback",
      idempotencyKey: "complete:rollback"
    });
    assert.equal(recovered.task.lifecycle_state, "done");
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("completion audit is queryable and completion metadata is omitted without authorization", async () => {
  const f = await fixture();
  try {
    const service = new TaskCompletionService({ store: projectWorkspaceTestStore(f.store) });
    const receipt = await service.issueMacOSIntent(
      f.task.id, uiIntentInput(f.task, "query"), { type: "user", id: "user:local-macos" }
    );
    const result = await service.completeFromMacOS(f.task.id, {
      intentToken: receipt.intentToken,
      requestId: "intent-request:query",
      idempotencyKey: "complete:query"
    });
    assert.equal((await service.listAudit(f.task.id))[0].operationId, result.operation.operationId);
    assert.equal((await service.getAuditOperation(result.operation.operationId)).taskId, f.task.id);

    const legacy = (await f.entities.createTask({
      id: "task:legacy", projectId: f.project.id, title: "Historical_completion", lifecycleState: "in_progress"
    }));
    f.store.db.run(
      `INSERT INTO task_completion_authorizations
       (operation_id, task_id, project_id, source_type, nonce, validated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ["legacy-fixture", legacy.id, f.project.id, "direct_macos_ui_action", "fixture", new Date().toISOString()]
    );
    f.store.db.run(
      "UPDATE tasks SET lifecycle_state='done', completion_operation_id='legacy-fixture', completion_source_type='direct_macos_ui_action' WHERE id=?",
      [legacy.id]
    );
    f.store.db.run(
      "UPDATE tasks SET completion_operation_id=NULL, completion_source_type=NULL WHERE id=?",
      [legacy.id]
    );
    const presented = presentTaskAcceptance((await f.entities.getTask(legacy.id)));
    assert.equal(presented.completionSource, undefined);
    assert.equal(f.store.listTaskCompletionOperations(legacy.id).length, 0);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

async function sessionFixture(t) {
  const f = await fixture();
  t.after(async () => {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  });
  const sessionId = "provider-session:completion";
  const logicalSessionId = "session:logical-completion";
  const agentId = f.agent.agentId;
  f.store.createSession({
    id: sessionId, title: "Worker", agentId, provider: "provider:test",
    sessionKind: "worker", projectId: f.project.id, taskId: f.task.id
  });
  const logical = f.store.createLogicalSessionRoute({
    logicalSessionId, legacySessionId: sessionId,
    providerThreadId: "thread:completion", providerSessionId: "provider-native:completion",
    providerId: "provider:test", boundCwd: f.directory, sessionName: "Completion worker"
  });
  new CollaborationCore(f.store).bindSession({ agentId, sessionId });
  const store = projectWorkspaceTestStore(f.store);
  const service = new TaskCompletionService({ store });
  const input = {
    targetTaskId: f.task.id, projectId: f.project.id,
    requestId: "session-request:one", idempotencyKey: "session-completion:one"
  };
  return { ...f, logical, service, input, metadata: { sessionId, logicalSessionId, agentId } };
}

test("the Tool Host completes without a user message or turn and the service preserves the receipt", async t => {
  const f = await sessionFixture(t);
  const store = projectWorkspaceTestStore(f.store);
  const commands = createSessionTaskCommands({
    store, taskCompletionService: f.service, presentTaskForClient: presentTaskAcceptance
  });
  const host = new ToolHostService({
    registry: {}, catalog: createHostToolCatalog({ ...commands, getProjectCodeApplicationService: () => null }),
    resolveInvocation: createAsyncSessionToolContextResolver(store)
  });
  const invoke = () => host.execute({
    evidence: { kind: "provider-binding", providerBindingId: f.logical.activeBinding.bindingId },
    tool: "corptie_tool_call", arguments: { tool: "corptie_task_complete", arguments: f.input }
  });
  const first = await invoke();
  assert.equal(first.task.lifecycleState, "done");
  assert.equal(first.task.completionSource.sourceType, "session_tool");
  assert.equal(first.operation.logicalSessionId, f.metadata.logicalSessionId);
  assert.deepEqual(first.operation.details.actor, {
    type: "session", id: f.metadata.logicalSessionId, agentId: f.agent.agentId
  });
  assert.equal(first.operation.userMessageEventId, null);
  assert.equal(first.operation.userMessageSequence, null);
  assert.equal(first.operation.turnId, null);
  assert.equal(first.operation.uiReceiptId, null);
  // Completion archives the worker and closes its gateway. Already admitted retries
  // must still resolve to the original operation in the completion service.
  assert.equal(f.store.getSession(f.metadata.sessionId).archived, true);
  await assert.rejects(invoke(), { code: "SESSION_TOOL_SCOPE_REQUIRED" });
  const replay = await f.service.completeFromSession(f.input, f.metadata);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.operation.operationId, first.operation.operationId);
  assert.equal(f.store.listTaskCompletionOperations(f.task.id).length, 1);
  await assert.rejects(f.service.completeFromSession(f.input, {
    ...f.metadata, sessionId: "provider-session:other"
  }), { code: "LOGICAL_SESSION_MISMATCH" });
  await assert.rejects(f.service.completeFromSession({
    ...f.input, requestId: "new-request"
  }, f.metadata), { code: "COMPLETION_IDEMPOTENCY_CONFLICT" });
});

for (const source of [
  { type: "desktop" },
  { type: "collaboration", taskId: "task:one" },
  { type: "scheduled_session_task", automationId: "automation:one" }
]) {
  test(`Session completion is independent of the ${source.type} message and its wording`, async t => {
    const f = await sessionFixture(t);
    f.store.createUserMessageDelivery({
      deliveryId: "delivery:completion", messageId: "message:completion",
      sessionId: f.metadata.sessionId, binding: f.logical.activeBinding,
      agentId: f.agent.agentId, text: "现在进展如何？", source
    });
    const result = await f.service.completeFromSession(f.input, { ...f.metadata, turnId: "turn:current" });
    assert.equal(result.task.lifecycle_state, "done");
    assert.equal(result.operation.sourceType, "session_tool");
    assert.equal(result.operation.userMessageEventId, null);
    assert.equal(result.operation.turnId, "turn:current");
  });
}

test("Session completion still checks the authenticated binding, exact Task and Project", async t => {
  const f = await sessionFixture(t);
  const other = await f.entities.createTask({
    id: "task:other", projectId: f.project.id, title: "Other_target", lifecycleState: "in_progress"
  });
  const cases = [
    { scope: { logicalSessionId: null }, code: "LOGICAL_SESSION_MISMATCH" },
    { scope: { logicalSessionId: f.metadata.sessionId }, code: "LOGICAL_SESSION_MISMATCH" },
    { scope: { bindingId: "binding:stale" }, code: "SESSION_BINDING_CHANGED" },
    { scope: { routingVersion: f.logical.routingVersion + 1 }, code: "SESSION_BINDING_CHANGED" },
    { scope: { agentId: "agent:other" }, code: "SESSION_ACTOR_MISMATCH" },
    { args: { targetTaskId: other.id }, code: "TASK_SESSION_UNAUTHORIZED" },
    { args: { projectId: "work:other" }, code: "TASK_PROJECT_MISMATCH" }
  ];
  for (const [index, { args, scope, code }] of cases.entries()) {
    const input = { ...f.input, idempotencyKey: `attempt:${index}`, ...args };
    await assert.rejects(f.service.completeFromSession(input, { ...f.metadata, ...scope }), { code });
    const audit = f.store.getTaskCompletionOperationByIdempotency("session_tool", input.idempotencyKey);
    assert.equal(audit.result, "rejected");
    assert.equal(audit.errorCode, code);
  }
  assert.equal(f.store.getTask(f.task.id).lifecycle_state, "in_progress");
  assert.equal(f.store.getTask(other.id).lifecycle_state, "in_progress");
});
