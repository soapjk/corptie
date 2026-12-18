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
import { ChildDeliveryApprovalService } from "../src/application/childDeliveryApprovalService.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

// Exercise the existing one-shot approval and audit transaction only for
// child deliveries. Git and artifact verification have separate integration tests.
function approvalService(options) {
  const service = new ChildDeliveryApprovalService(options);
  service.childDelivery = {
    async prepareVersion(taskId) {
      const task = await options.store.getTask(taskId);
      return { taskId, taskRevision: task.revision, parentTaskId: task.parent_task_id,
        projectId: task.project_id, artifacts: [] };
    },
    async wake() {}
  };
  return service;
}

async function fixture({ child = true } = {}) {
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
  const target = child ? store.createTask({projectId:project.id,title:"Delivery",parentTaskId:task.id,
    lifecycleState:"in_progress"}, {}, {expectedParentResourceVersion:store.getTask(task.id).resource_version}) : task;
  return { directory, dbPath, configPath, store, entities, agent, project, task:target };

}

function uiIntentInput(task, suffix = "one") {
  return {
    requestId: `intent-request:${suffix}`,
    interactionId: `interaction:${suffix}`,
    uiSurface: "child_delivery_confirmation",
    displayedTaskId: task.id,
    displayedTaskTitle: task.title,
    displayedAcceptanceStatus: "passed"
  };
}

test("macOS direct intent is target-bound, one-time, audited, and idempotently retryable", async () => {
  const f = await fixture();
  try {
    const service = approvalService({ store: projectWorkspaceTestStore(f.store) });
    const receipt = await service.issueMacOSIntent(
      f.task.id, uiIntentInput(f.task), { type: "user", id: "user:local-macos" }
    );
    const request = {
      intentToken: receipt.intentToken,
      requestId: "intent-request:one",
      idempotencyKey: "complete:one"
    };
    const first = await service.approveFromMacOS(f.task.id, request);
    const replay = await service.approveFromMacOS(f.task.id, request);
    assert.equal(first.task.lifecycle_state, "in_progress");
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
      () => approvalService({ store: projectWorkspaceTestStore(f.store) }).approveFromMacOS(f.task.id, {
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
    const other = f.store.createTask({projectId:f.project.id,title:"Other",parentTaskId:f.task.parent_task_id},
      {}, {expectedParentResourceVersion:f.store.getTask(f.task.parent_task_id).resource_version});
    const service = approvalService({ store: projectWorkspaceTestStore(f.store) });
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
      () => service.approveFromMacOS(other.id, {
        intentToken: receipt.intentToken, requestId: "intent-request:cross", idempotencyKey: "cross-target"
      }),
      (error) => error.code === "COMPLETION_INTENT_TARGET_MISMATCH"
    );
    const expiring = approvalService({
      store: projectWorkspaceTestStore(f.store), uiTtlMs: 1, now: () => new Date("2026-08-29T00:00:00.000Z")
    });
    const expired = await expiring.issueMacOSIntent(
      f.task.id, uiIntentInput(f.task, "expired"), { type: "user", id: "user:local-macos" }
    );
    const later = approvalService({ store: projectWorkspaceTestStore(f.store), now: () => new Date("2026-08-29T00:00:01.000Z") });
    await assert.rejects(
      () => later.approveFromMacOS(f.task.id, {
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
    const receipt = await approvalService({ store:projectWorkspaceTestStore(store) }).issueMacOSIntent(
      f.task.id, uiIntentInput(f.task, "restart"), { type: "user", id: "user:local-macos" }
    );
    await store.close();
    store = new CorptieStore({ dbPath: f.dbPath, configPath: f.configPath });
    await store.initialize();
    const service = approvalService({ store:projectWorkspaceTestStore(store) });
    const attempts = await Promise.all(["race:a", "race:b"].map(async (idempotencyKey) => {
      try {
        return (await service.approveFromMacOS(f.task.id, {
          intentToken: receipt.intentToken, requestId: "intent-request:restart", idempotencyKey
        })).operation.result;
      } catch (error) {
        return error.code;
      }
    }));
    assert.equal(attempts.filter((value) => value === "succeeded").length, 1);
    assert.equal(store.getTask(f.task.id).lifecycle_state, "in_progress");
  } finally {
    await store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("completion transaction rolls back receipt consumption and status when audit persistence fails", async () => {
  const f = await fixture();
  try {
    const service = approvalService({ store: projectWorkspaceTestStore(f.store) });
    const receipt = await service.issueMacOSIntent(
      f.task.id, uiIntentInput(f.task, "rollback"), { type: "user", id: "user:local-macos" }
    );
    // The worker writes through a separate connection to this fixture database.
    f.store.db.run(`CREATE TRIGGER reject_completion_audit
      BEFORE INSERT ON task_completion_operations
      BEGIN SELECT RAISE(ABORT, 'simulated audit persistence failure'); END`);
    await assert.rejects(() => service.approveFromMacOS(f.task.id, {
      intentToken: receipt.intentToken,
      requestId: "intent-request:rollback",
      idempotencyKey: "complete:rollback"
    }), /simulated audit persistence failure/);
    assert.equal(f.store.getTask(f.task.id).lifecycle_state, "in_progress");
    assert.equal(f.store.getTaskCompletionIntent(receipt.receiptId).consumedOperationId, null);
    f.store.db.run("DROP TRIGGER reject_completion_audit");
    const recovered = await service.approveFromMacOS(f.task.id, {
      intentToken: receipt.intentToken,
      requestId: "intent-request:rollback",
      idempotencyKey: "complete:rollback"
    });
    assert.equal(recovered.task.lifecycle_state, "in_progress");
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("completion audit is queryable and completion metadata is omitted without authorization", async () => {
  const f = await fixture();
  try {
    const service = approvalService({ store: projectWorkspaceTestStore(f.store) });
    const receipt = await service.issueMacOSIntent(
      f.task.id, uiIntentInput(f.task, "query"), { type: "user", id: "user:local-macos" }
    );
    const result = await service.approveFromMacOS(f.task.id, {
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
  const f = await fixture({child:false});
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
  const service = approvalService({ store });
  const input = {
    targetTaskId: f.task.id, projectId: f.project.id,
    requestId: "session-request:one", idempotencyKey: "session-completion:one"
  };
  return { ...f, logical, service, input, metadata: { sessionId, logicalSessionId, agentId } };
}

test("a stale tool call at turn end leaves the next user instruction queued and the binding available", async t => {
  const f = await sessionFixture(t);
  const store = projectWorkspaceTestStore(f.store);
  const commands = createSessionTaskCommands({
    store, childDeliveryApprovalService: f.service, presentTaskForClient: presentTaskAcceptance
  });
  const host = new ToolHostService({
    registry: {}, catalog: createHostToolCatalog({ ...commands, getProjectCodeApplicationService: () => null }),
    resolveInvocation: createAsyncSessionToolContextResolver(store)
  });
  const invoke = () => host.execute({
    evidence: { kind: "provider-binding", providerBindingId: f.logical.activeBinding.bindingId },
    tool: "corptie_tool_call", arguments: { tool: "corptie_task_complete", arguments: f.input }
  });
  const {sessionId, logicalSessionId} = f.metadata;
  f.store.enqueueAgentTask({taskId:"next",agentId:f.agent.agentId,sessionId,kind:"user",
    text:"中英文",source:{type:"desktop"},priority:100});
  await assert.rejects(invoke(), { code: "SESSION_TOOL_FORBIDDEN" });
  assert.equal(f.service.completeFromSession,undefined);
  assert.equal(f.store.getSession(sessionId).archived,false);
  assert.equal(f.store.getLogicalSession(logicalSessionId).archived,false);
  assert.equal(f.store.getAgentTask("next").status,"queued");
  assert.equal(f.store.listTaskCompletionOperations(f.task.id).length,0);
  for (const id of ["user:local-macos","user:paired-device:ipad"]) {
    await assert.rejects(f.service.issueUserIntent(f.task.id,uiIntentInput(f.task),{type:"user",id}),
      {code:"CHILD_DELIVERY_REQUIRED"});
  }
  assert.equal(f.store.getTask(f.task.id).lifecycle_state,"in_progress");
  assert.equal(f.store.getSession(sessionId).archived,false);
});
