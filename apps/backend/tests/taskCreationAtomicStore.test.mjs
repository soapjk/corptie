import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { createTaskAndSession } from "../src/application/taskCreationApplicationService.mjs";
import { createControlPlaneProjection } from "../src/application/controlPlaneProjection.mjs";

test("pending and failed creation is hidden from lists, hierarchy and delta; retry publishes one complete pair", async t => {
  const root = await mkdtemp(join(tmpdir(), "corptie-task-creation-"));
  const store = new CorptieStore({ dataRoot: root, dbPath: join(root, "store.sqlite"), configPath: join(root, "config.json") });
  await store.initialize();
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  const events = [];
  const projectService = new ProjectApplicationService({ store:projectWorkspaceTestStore(store), onEntityChanged: (type, data) => events.push({ type, ...data }) });
  const agent = store.createAgent({ name: "Worker", role: "independentContributor" });
  const project = (await projectService.createProject({ name: "Creation", contributorAgentIds: [agent.agentId] }));
  const projection = createControlPlaneProjection({ store:projectWorkspaceTestStore(store), environmentName: "test", decorateSessionForClient: x => x });
  let taskId;
  const options = { projectService, sourceSessionId: "logical:source", providerId: "test", idempotencyKey: "atomic",
    taskInput: { projectId: project.id, title: "Atomic", mainAgentId: agent.agentId } };
  await assert.rejects(createTaskAndSession({ ...options, startProjectSession: async command => {
    taskId = command.taskId;
    assert.equal(store.getTask(taskId).creation_state, "pending");
    assert.deepEqual(store.listTasksByProject(project.id), []);
    assert.deepEqual(store.listTasks(), []);
    assert.equal((await projection.readControlPlaneEntity("task", taskId)), null);
    assert.equal(JSON.stringify(store.listTaskHierarchyPage({ projectId: project.id })).includes(taskId), false);
    assert.equal(events.some(event => event.type === "TaskChanged" && event.action === "created"), false);
    throw Object.assign(new Error("Provider unavailable"), { code: "PROVIDER_UNAVAILABLE" });
  } }), { code: "PROVIDER_UNAVAILABLE" });
  assert.equal(store.getTask(taskId).creation_state, "failed");
  assert.equal(store.getTask(taskId).creation_error_code, "PROVIDER_UNAVAILABLE");
  assert.deepEqual(store.listTasks(), []);
  assert.throws(() => store.setTaskCreationState(taskId, "ready"), { code: "TASK_SESSION_BINDING_INCOMPLETE" });
  const created = await createTaskAndSession({ ...options, startProjectSession: async command => {
    store.upsertSession({ id: "session:companion", title: "Companion", sessionKind: "worker", projectId: project.id,
      taskId: command.taskId, agentId: agent.agentId, provider: "test", status: "idle" });
    store.bindSessionToTask("session:companion", command.taskId, project.id);
    return { status: "ready", session: store.getSession("session:companion") };
  } });
  assert.equal(created.task.id, taskId);
  assert.equal(store.getTask(taskId).creation_state, "ready");
  assert.equal(store.listTasksByProject(project.id).length, 1);
  assert.equal((await projection.readControlPlaneEntity("task", taskId)).currentSessionId, "session:companion");
  const revision = store.stateRevision();
  assert.equal(store.getTask(taskId).title, "Companion");
  await createTaskAndSession({ ...options, startProjectSession: async () => assert.fail("Replay must not start another Session") });
  assert.equal(store.stateRevision(), revision, "successful idempotent replay does not invalidate the UI again");
  await assert.rejects(createTaskAndSession({ ...options, taskInput: { ...options.taskInput, title: "Companion" },
    startProjectSession: async () => assert.fail("A changed request must not start a Session")
  }), { code: "ENTITY_CREATION_CONFLICT" });
  assert.equal(store.stateRevision(), revision, "the displayed title cannot replace the original request");
  const child = store.createTask({ id: "task:staged-child", projectId: project.id, parentTaskId: taskId,
    title: "Child", mainAgentId: agent.agentId }, {}, { creationPending: true,
    expectedParentResourceVersion: store.getTask(taskId).resource_version });
  assert.equal(store.hasTaskChildren(taskId), true, "in-flight children still protect the parent");
  assert.throws(() => store.markTaskDeletion(taskId, "deleted"), /TASK_HIERARCHY_DEPENDENCY/);
  store.setTaskCreationState(child.id, "failed", "START_FAILED");
  assert.equal(store.hasTaskChildren(taskId), false, "failed creation evidence is not a live child Task");
  store.markTaskDeletion(taskId, "deleted");
  assert.equal(store.getTask(child.id).parent_task_id, taskId, "audit relationships remain retained");
});
