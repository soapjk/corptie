import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { createAndStartWorkerSession } from "../src/application/taskCreationApplicationService.mjs";
import { createControlPlaneProjection } from "../src/application/controlPlaneProjection.mjs";

test("pending and failed creation is hidden from lists, hierarchy and delta; retry publishes one complete pair", async t => {
  const root = await mkdtemp(join(tmpdir(), "corptie-task-creation-"));
  const store = new CorptieStore({ dataRoot: root, dbPath: join(root, "store.sqlite"), configPath: join(root, "config.json"), manageProcessEnvironment: false });
  await store.initialize({ resolveDataPath: false });
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  const events = [];
  const projectService = new ProjectApplicationService({ store:projectWorkspaceTestStore(store), onEntityChanged: (type, data) => events.push({ type, ...data }) });
  const agent = store.createAgent({ name: "Worker", role: "independentContributor" });
  const project = (await projectService.createProject({ name: "Creation", contributorAgentIds: [agent.agentId] }));
  const projection = createControlPlaneProjection({ store:projectWorkspaceTestStore(store), environmentName: "test", decorateSessionForClient: x => x });
  let workerSessionId;
  const options = { projectService, sourceSessionId: "logical:source", providerId: "test", idempotencyKey: "atomic",
    taskInput: { projectId: project.id, title: "Atomic", mainAgentId: agent.agentId } };
  await assert.rejects(createAndStartWorkerSession({ ...options, startProjectSession: async command => {
    workerSessionId = command.workerSessionId;
    assert.equal(store.getWorkerSession(workerSessionId).creation_state, "pending");
    assert.deepEqual(store.listWorkerSessionsByProject(project.id), []);
    assert.deepEqual(store.listWorkerSessions(), []);
    assert.equal((await projection.readControlPlaneEntity("workerSession", workerSessionId)), null);
    assert.equal(JSON.stringify(store.listWorkerSessionHierarchyPage({ projectId: project.id })).includes(workerSessionId), false);
    assert.equal(events.some(event => event.type === "WorkerSessionChanged" && event.action === "created"), false);
    throw Object.assign(new Error("Provider unavailable"), { code: "PROVIDER_UNAVAILABLE" });
  } }), { code: "PROVIDER_UNAVAILABLE" });
  assert.equal(store.getWorkerSession(workerSessionId).creation_state, "failed");
  assert.equal(store.getWorkerSession(workerSessionId).creation_error_code, "PROVIDER_UNAVAILABLE");
  assert.deepEqual(store.listWorkerSessions(), []);
  assert.throws(() => store.setWorkerSessionCreationState(workerSessionId, "ready"), { code: "TASK_SESSION_BINDING_INCOMPLETE" });
  const created = await createAndStartWorkerSession({ ...options, startProjectSession: async command => {
    assert.equal(command.workerSessionId, workerSessionId);
    assert.equal(Object.hasOwn(command, "taskId"), false);
    assert.throws(() => store.createSession({ id: "session:companion", workerSessionId,
      agentId: agent.agentId, projectId: project.id }), { code: "SESSION_BINDING_CHANGED" });
    assert.equal(store.getWorkerSession(workerSessionId).legacy_session_id, null);
    store.createSession({ id: workerSessionId, workerSessionId, sessionKind: "worker", projectId: project.id,
      agentId: agent.agentId, provider: "test", status: "idle" });
    store.createLogicalSessionRoute({ logicalSessionId: workerSessionId, legacySessionId: workerSessionId,
      providerId: "test", providerThreadId: "native:companion", boundCwd: root });
    store.renameSession(workerSessionId, "Companion");
    return { status: "ready", session: store.getSession(workerSessionId) };
  } });
  assert.equal(created.task.id, workerSessionId);
  assert.equal(store.getWorkerSession(workerSessionId).creation_state, "ready");
  assert.equal(store.listWorkerSessionsByProject(project.id).length, 1);
  assert.equal((await projection.readControlPlaneEntity("workerSession", workerSessionId)).currentSessionId, workerSessionId);
  const revision = store.stateRevision();
  assert.equal(store.getWorkerSession(workerSessionId).title, "Companion");
  await createAndStartWorkerSession({ ...options, startProjectSession: async () => assert.fail("Replay must not start another Session") });
  assert.equal(store.stateRevision(), revision, "successful idempotent replay does not invalidate the UI again");
  await assert.rejects(createAndStartWorkerSession({ ...options, taskInput: { ...options.taskInput, title: "Companion" },
    startProjectSession: async () => assert.fail("A changed request must not start a Session")
  }), { code: "ENTITY_CREATION_CONFLICT" });
  assert.equal(store.stateRevision(), revision, "the displayed title cannot replace the original request");
  const child = store.createWorkerSession({ id: "session:staged-child", projectId: project.id, parentWorkerSessionId: workerSessionId,
    title: "Child", mainAgentId: agent.agentId }, {}, { creationPending: true,
    expectedParentResourceVersion: store.getWorkerSession(workerSessionId).ownership_revision });
  assert.equal(store.hasWorkerSessionChildren(workerSessionId), true, "in-flight children still protect the parent");
  assert.throws(() => store.markWorkerSessionDeletion(workerSessionId, "deleted"), /WORKER_SESSION_HIERARCHY_DEPENDENCY/);
  store.setWorkerSessionCreationState(child.id, "failed", "START_FAILED");
  assert.equal(store.hasWorkerSessionChildren(workerSessionId), false, "failed creation evidence is not a live child Task");
  store.markWorkerSessionDeletion(workerSessionId, "deleted");
  assert.equal(store.getWorkerSession(child.id).parent_logical_session_id, workerSessionId, "audit relationships remain retained");
});
