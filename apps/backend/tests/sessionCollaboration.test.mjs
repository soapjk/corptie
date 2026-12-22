import { seedCoordinationStartupReceipt } from "./helpers/coordinationStartupTestReceipt.mjs";
import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { AsyncArtifactService as ArtifactService } from "../src/application/asyncArtifactService.mjs";
import {
  collaborationSessionEligibility,
  SessionCollaborationService
} from "../src/application/sessionCollaborationService.mjs";
import { CollaborationCore } from "../src/collaboration/collaborationCore.mjs";
import { resolveChannelRecipientSession } from "../src/collaboration/collaborationHttpApi.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-session-collaboration-"));
  const store = new CorptieStore({ dataRoot: directory, manageProcessEnvironment: false, dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json") });
  await store.initialize({initializeRuntimeIndexes:false});
  store.testDefaultProviderId="codex-app-server";
  const core = new CollaborationCore(store);
  const projectService = new ProjectApplicationService({ store: projectWorkspaceTestStore(store) });
  const artifactService = new ArtifactService({ store: projectWorkspaceTestStore(store), contentRoot: store.layout.artifactsDirectory });
  await artifactService.initialize({ performMaintenance: false });
  const launches = [];
  let startImplementation = async input => {
    launches.push(input);
    const task = store.getWorkerSession(input.workerSessionId);
    session(store, core, { providerSessionId: `provider:started:${task.id}`, logicalSessionId: task.id,
      agentId: input.assigneeAgentId ?? task.role_id, kind: "worker", projectId: task.project_id, workerSessionId: task.id, cwd: directory });
    return { status: "ready", session: store.getSession(`provider:started:${task.id}`) };
  };
  const startup = {
    getSessionBinding: id => {
      const logical = store.getLogicalSession(id), current = store.getSession(logical?.legacySessionId);
      const receipt = store.selectOne("SELECT receipt_json FROM project_session_startup_receipts r JOIN project_session_startup_operations o USING(startup_operation_id) WHERE o.legacy_session_id=?", [current?.id]);
      return { status: "ready", session: current, task: store.getWorkerSession(current?.workerSessionId), receipt: receipt && JSON.parse(receipt.receipt_json) };
    },
    get start() { return async input => {
      const result = await startImplementation(input);
      if (result?.status !== "ready" || !store.getSession(result.session?.id)) return result;
      return seedCoordinationStartupReceipt(store, { workerSessionId: input.workerSessionId, sessionId: result.session.id,
        sourceSessionId: input.sourceSessionId, idempotencyKey: input.idempotencyKey });
    }; },
    set start(value) { startImplementation = value; }
  };
  const service = new SessionCollaborationService({
    store: projectWorkspaceTestStore(store), projectService, artifactService, collaborationCore: core,
    projectSessionStartApplicationService: startup, defaultProviderId: "codex-app-server"
  });
  return { directory, store, core, projectService, artifactService, service, launches };
}

test("Channel routing accepts an active exact Project Chat without using Worker-only Task routing", async () => {
  const service = {
    getSession: () => ({
      sessionId: "logical:marketcow-project-chat",
      agentId: "agent:marketcow",
      sessionKind: "projectChat",
      projectId: "work:marketcow",
      workerSessionId: null,
      active: true,
      routingRejectionReasons: []
    })
  };

  const recipient = (await resolveChannelRecipientSession(service, {}, "agent:source", {
    recipientSessionId: "logical:marketcow-project-chat",
    sessionAgentId: "agent:marketcow",
    targetProjectId: "work:marketcow"
  }));

  assert.equal(recipient.sessionId, "logical:marketcow-project-chat");
  assert.equal(recipient.sessionKind, "projectChat");
});

test("Exact Session lookup exposes inactive routes and rejects contradictory target selectors", async () => {
  const inactive = await resolveChannelRecipientSession({
    getSession: () => ({ sessionId:"logical:inactive",active:false,routingRejectionReasons:["active_binding_missing"] })
  }, {}, "agent:source", {recipientSessionId:"logical:inactive"});
  assert.deepEqual(inactive.routingRejectionReasons, ["active_binding_missing"]);

  (await assert.rejects(async () => (await resolveChannelRecipientSession({
    getSession: () => ({
      sessionId: "logical:target",
      agentId: "agent:target",
      projectId: "work:target",
      workerSessionId: null,
      active: true,
      routingRejectionReasons: []
    })
  }, {}, "agent:source", {
    recipientSessionId: "logical:target",
    targetProjectId: "work:different"
  })), error => error.code === "CHANNEL_TARGET_RESOURCE_MISMATCH"
    && error.statusCode === 409
    && error.message.includes("target_project_id")));
});

function session(store, core, input) {
  store.createSession({
    id: input.providerSessionId,
    title: input.logicalSessionId,
    agentId: input.agentId,
    sessionKind: input.kind,
    projectId: input.projectId,
    workerSessionId: input.workerSessionId
  });
  store.createLogicalSessionRoute({
    logicalSessionId: input.logicalSessionId,
    legacySessionId: input.providerSessionId,
    providerThreadId: `thread:${input.providerSessionId}`,
    providerSessionId: input.providerSessionId,
    providerId: "codex-app-server",
    boundCwd: input.cwd,
    sessionName: input.logicalSessionId
  });
  core.bindSession({ agentId: input.agentId, sessionId: input.providerSessionId });
}

function taskCreationEvidence(store, input) {
  const suffix = input.suffix ?? "create";
  const logical = store.getLogicalSession(input.logicalSessionId);
  const message = store.createUserMessageDelivery({
    deliveryId: `delivery:${suffix}`,
    messageId: `message:${suffix}`,
    sessionId: input.providerSessionId,
    binding: logical.activeBinding,
    agentId: input.agentId,
    text: input.text ?? "请创建一个新的 Task 来处理这项工作",
    source: input.source ?? { type: "desktop" }
  });
  store.updateMessageDelivery(message.delivery.deliveryId, {
    status: "accepted",
    providerTurnId: `turn:${suffix}`,
    providerAcknowledgedAt: new Date().toISOString()
  });
  const event = store.getSessionEvent(`user-message:message:${suffix}`);
  return {
    logicalSessionId: input.logicalSessionId,
    userMessageEventId: event.eventId,
    userMessageSequence: event.sequence,
    turnId: `turn:${suffix}`
  };
}

let collaborationArtifactTurn = 0;
async function readPinnedArtifact(service, context, artifact, reference) {
  return (await service.get(context, artifact.artifactId, {
    version: reference.pinnedVersion,
    contentHash: reference.pinnedHash,
    referenceId: reference.referenceId,
    turnExecutionId: `collaboration-artifact-turn:${++collaborationArtifactTurn}`
  }));
}

function registerRepository(store, repositoryId) {
  const observedAt = "2026-08-23T00:00:00.000Z";
  store.upsertGitWorkspaceSnapshot({
    repository: {
      id: repositoryId,
      commonGitDirCanonicalPath: `/tmp/${repositoryId}/.git`,
      discoveredAt: observedAt,
      lastValidatedAt: observedAt
    },
    worktrees: [{
      worktreeId: `worktree:${repositoryId}`,
      repositoryId,
      path: `/tmp/${repositoryId}`,
      canonicalPath: `/tmp/${repositoryId}`,
      gitDirCanonicalPath: `/tmp/${repositoryId}/.git`,
      isMain: true,
      availability: "available",
      headOid: "b".repeat(40),
      branchRef: "refs/heads/main",
      branchName: "main",
      isDetached: false,
      isLocked: false,
      lockReason: null,
      isPrunable: false,
      pruneReason: null,
      inventoryVersion: "inventory:collaboration",
      observedAt
    }],
    inventoryVersion: "inventory:collaboration",
    observedAt
  });
}

test("an interrupted Worker remains an active collaboration delivery target", async () => {
  const f = await fixture();
  try {
    const agent = f.store.createAgent({
      id: "agent:interrupted-target",
      name: "Interrupted Target",
      role: "independentContributor"
    });
    const project = (await f.projectService.createProject({
      name: "Interrupted_Target_Work",
      contributorAgentIds: [agent.agentId]
    }));
    const task = (await f.projectService.createWorkerSession({
      projectId: project.id,
      title: "Continue_after_interruption",
      mainAgentId: agent.agentId
    }));
    session(f.store, f.core, {
      providerSessionId: "provider:interrupted-target",
      logicalSessionId: task.id,
      agentId: agent.agentId,
      kind: "worker",
      projectId: project.id,
      workerSessionId: task.id,
      cwd: f.directory
    });
    f.store.db.run(
      `UPDATE sessions SET status='cancelled',
       raw_json='{"capabilities":{"canSend":false}}'
       WHERE id='provider:interrupted-target'`
    );

    const eligibility = (await collaborationSessionEligibility(projectWorkspaceTestStore(f.store), task.id));
    assert.equal(eligibility.active, true);
    assert.deepEqual(eligibility.reasons, []);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("same-Agent Sessions are separately discoverable and can collaborate without shared-context assumptions", async () => {
  const f = await fixture();
  try {
    const agent = f.store.createAgent({ id: "agent:same", name: "Same Agent", role: "independentContributor" });
    const project = (await f.projectService.createProject({ name: "One_Work", contributorAgentIds: [agent.agentId] }));
    const source = (await f.projectService.createWorkerSession({ projectId: project.id, title: "Source" }));
    const target = (await f.projectService.createWorkerSession({ projectId: project.id, title: "Target", mainAgentId: agent.agentId }));
    session(f.store, f.core, { providerSessionId: "provider:one", logicalSessionId: source.id, agentId: agent.agentId, kind: "worker", projectId: project.id, workerSessionId: source.id, cwd: f.directory });
    session(f.store, f.core, { providerSessionId: "provider:two", logicalSessionId: target.id, agentId: agent.agentId, kind: "worker", projectId: project.id, workerSessionId: target.id, cwd: f.directory });

    const discovered = (await f.service.discoverSessions({ sessionId: "provider:one" }, agent.agentId));
    assert.deepEqual(new Set(discovered.map((item) => item.sessionId)), new Set([source.id, target.id]));
    assert.ok(discovered.every((item) => item.agentId === agent.agentId));

  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("peer Project discovery exposes context without allowing Project Chat as a delivery target", async () => {
  const f = await fixture();
  try {
    const sourceAgent = f.store.createAgent({ id: "agent:source", name: "Source", role: "independentContributor" });
    const peerAgent = f.store.createAgent({ id: "agent:marketcow", name: "MarketCow", role: "independentContributor" });
    const repositoryId = "repository:marketcow";
    registerRepository(f.store, repositoryId);
    const sourceProject = (await f.projectService.createProject({ name: "Corptie", contributorAgentIds: [sourceAgent.agentId] }));
    const peerProject = (await f.projectService.createProject({
      name: "MarketCow", contributorAgentIds: [peerAgent.agentId],
      workspaceId: f.store.getGitRepository(repositoryId).workspaceId
    }));
    const peerTask = (await f.projectService.createWorkerSession({ projectId: peerProject.id, title: "Existing", mainAgentId: peerAgent.agentId }));
    session(f.store, f.core, { providerSessionId: "provider:source", logicalSessionId: "session:source", agentId: sourceAgent.agentId, kind: "projectChat", projectId: sourceProject.id, cwd: "/source/private" });
    session(f.store, f.core, { providerSessionId: "provider:marketcow-chat", logicalSessionId: "session:marketcow-chat", agentId: peerAgent.agentId, kind: "projectChat", projectId: peerProject.id, cwd: "/marketcow/private" });
    session(f.store, f.core, { providerSessionId: "provider:marketcow-worker", logicalSessionId: peerTask.id, agentId: peerAgent.agentId, kind: "worker", projectId: peerProject.id, workerSessionId: peerTask.id, cwd: "/marketcow/task" });
    const metadata = { sessionId: "provider:source" };

    const all = await f.service.discoverSessions(metadata, sourceAgent.agentId);
    assert.ok(all.some(session => session.sessionId === peerTask.id));
    const discovered = (await f.service.discoverSessions(metadata, sourceAgent.agentId, {
      agentId: peerAgent.agentId, projectId: peerProject.id
    }));
    assert.deepEqual(new Set(discovered.map((item) => item.sessionId)), new Set(["session:marketcow-chat", peerTask.id]));
    assert.ok(discovered.every((item) => item.visibilityScope === "peer_project"));
    assert.ok(discovered.every((item) => item.workspace.path.startsWith("/marketcow/")));
    assert.ok(discovered.every((item) => item.providerSessionId.startsWith("provider:marketcow")));
    assert.ok(discovered.every((item) => item.collaborationCapabilities.includes("receive_message")));

    assert.equal((await f.service.getWorkerSession(metadata, sourceAgent.agentId, peerTask.id)).id, peerTask.id);
    (await assert.rejects(async () => (await f.service.createWorkerSession(metadata, sourceAgent.agentId, {
      title: "Illegaltargetwrite", agentId: peerAgent.agentId, idempotencyKey: "illegal:target"
    })), { code: "AGENT_OUTSIDE_PROJECT" }));
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("Worker creates an independent Task with Session provenance and retries idempotently", async () => {
  const f = await fixture();
  try {
    const agent = f.store.createAgent({ id: "agent:worker", name: "Worker", role: "independentContributor" });
    const project = (await f.projectService.createProject({ name: "Scoped", contributorAgentIds: [agent.agentId] }));
    const source = (await f.projectService.createWorkerSession({ projectId: project.id, title: "Source" }));
    session(f.store, f.core, { providerSessionId: "provider:worker", logicalSessionId: source.id, agentId: agent.agentId, kind: "worker", projectId: project.id, workerSessionId: source.id, cwd: f.directory });
    const metadata = { sessionId: "provider:worker" };

    const created = (await f.service.createWorkerSession(metadata, agent.agentId, {
      title: "Independent",
      idempotencyKey: "create:independent"
    }));
    const replay = (await f.service.createWorkerSession(metadata, agent.agentId, {
      title: "Independent",
      idempotencyKey: "create:independent"
    }));
    assert.equal(replay.task.id, created.task.id);
    assert.equal(replay.idempotentReplay, true);
    assert.deepEqual(f.store.listWorkerSessionDependencies(created.task.id), []);
    assert.equal(created.task.parentWorkerSessionId, null);
    assert.equal(f.store.getWorkerSession(created.task.id).parent_logical_session_id, null);
    assert.equal(f.store.getWorkerSession(created.task.id).source_worker_session_id, null);
    const origin = f.store.getWorkerSessionCreationOrigin(created.task.id);
    assert.equal(origin.creatorSessionId, source.id);
    assert.equal(origin.creationContextWorkerSessionId, source.id);
    (await assert.rejects(async () => (await f.service.createWorkerSession(metadata, agent.agentId, {
      title: "Deprecated_hierarchy", relationship: "depends_on", idempotencyKey: "create:deprecated"
    })), { code: "UNKNOWN_FIELD" }));
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("tool Task creation uses one service operation to persist the Task and bind its Session", async () => {
  const f = await fixture();
  try {
    const agent = f.store.createAgent({ id: "agent:atomic-tool", name: "Atomic Tool", role: "independentContributor" });
    const project = (await f.projectService.createProject({ name: "Atomic_Tool_Work", contributorAgentIds: [agent.agentId] }));
    session(f.store, f.core, {
      providerSessionId: "provider:atomic-source", logicalSessionId: "session:atomic-source",
      agentId: agent.agentId, kind: "projectChat", projectId: project.id, cwd: f.directory
    });
    await f.store.updateSettings({ newSessionDefaults: {
      taskCreation: { providerId: "claude-sdk", model: "selected-model", reasoningLevel: "high" }
    } });
    let startCount = 0;
    f.service.projectSessionStartApplicationService.start = async ({ workerSessionId, assigneeAgentId, providerId, model, reasoningLevel }) => {
      assert.equal(providerId, "claude-sdk");
      assert.equal(model, "selected-model");
      assert.equal(reasoningLevel, "high");
      startCount += 1;
      session(f.store, f.core, {
        providerSessionId: "provider:atomic-worker", logicalSessionId: workerSessionId,
        agentId: assigneeAgentId, kind: "worker", projectId: project.id, workerSessionId, cwd: f.directory
      });
      return { status: "ready", session: f.store.getSession("provider:atomic-worker") };
    };
    const authorization = taskCreationEvidence(f.store, {
      providerSessionId: "provider:atomic-source",
      logicalSessionId: "session:atomic-source",
      agentId: agent.agentId,
      suffix: "atomic-create",
      text: "看它如何切换 Provider，客户端如何优化，你单独创建一个 task 去分析这个项目"
    });
    const input = {
      title: "Createdandstarted",
      agentId: agent.agentId,
      ...authorization,
      idempotencyKey: "tool-create:atomic"
    };

    const created = await f.service.createWorkerSessionAndSession(
      { sessionId: "provider:atomic-source" }, agent.agentId, input
    );
    const replay = await f.service.createWorkerSessionAndSession(
      { sessionId: "provider:atomic-source" }, agent.agentId, input
    );

    const stored = f.store.getWorkerSession(created.task.id);
    assert.equal(created.phase, "started");
    assert.equal(created.session.sessionId, created.task.id);
    assert.equal(stored.legacy_session_id, "provider:atomic-worker");
    assert.equal(Object.hasOwn(stored, "description"), false);
    assert.equal(Object.hasOwn(stored, "acceptance_criteria"), false);
    assert.equal(
      f.store.getWorkerSessionCreationOrigin(stored.id).creationContextMessageId,
      authorization.userMessageEventId
    );
    assert.equal(replay.task.id, created.task.id);
    assert.equal(replay.idempotentReplay, true);
    assert.equal(startCount, 1);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("tool Task creation rejects peer evidence", async () => {
  const f = await fixture();
  try {
    const agent = f.store.createAgent({ id: "agent:creation-guard", name: "Guard", role: "independentContributor" });
    const project = (await f.projectService.createProject({ name: "Guarded_creation", contributorAgentIds: [agent.agentId] }));
    session(f.store, f.core, {
      providerSessionId: "provider:creation-guard", logicalSessionId: "session:creation-guard",
      agentId: agent.agentId, kind: "projectChat", projectId: project.id, cwd: f.directory
    });
    const metadata = { sessionId: "provider:creation-guard" };
    const collaborationEvidence = taskCreationEvidence(f.store, {
      providerSessionId: "provider:creation-guard", logicalSessionId: "session:creation-guard",
      agentId: agent.agentId, suffix: "peer-create", source: { type: "collaboration", workerSessionId: "session:peer" },
      text: "请创建一个新的 Task"
    });
    await assert.rejects(
      f.service.createWorkerSessionAndSession(metadata, agent.agentId, {
        title: "Peer_initiated", agentId: agent.agentId,
        ...collaborationEvidence, idempotencyKey: "create:peer"
      }),
      (error) => error.code === "COLLABORATION_MESSAGE_NOT_AUTHORIZED"
    );

  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("Task creation validates, persists, and returns an existing Artifact reference", async () => {
  const f = await fixture();
  try {
    const agent = f.store.createAgent({ id: "agent:artifact-reference", name: "Artifact owner", role: "independentContributor" });
    const project = (await f.projectService.createProject({ name: "Artifact_Work", contributorAgentIds: [agent.agentId] }));
    session(f.store, f.core, {
      providerSessionId: "provider:artifact-reference", logicalSessionId: "session:artifact-reference",
      agentId: agent.agentId, kind: "projectChat", projectId: project.id, cwd: f.directory
    });
    const artifact = await f.artifactService.create({
      actorId: agent.agentId, sessionId: "provider:artifact-reference", projectId: project.id
    }, { title: "Implementation contract", content: "Use the shared contract." });

    const creation = { agentId: agent.agentId, ...taskCreationEvidence(f.store, {
      providerSessionId:"provider:artifact-reference", logicalSessionId:"session:artifact-reference",
      agentId:agent.agentId, suffix:"artifact-grant"
    }) };
    const created = (await f.service.createWorkerSessionAndSession({ sessionId: "provider:artifact-reference" }, agent.agentId, {
      ...creation,
      title: "Referencedwork", idempotencyKey: "create:with-artifact",
      artifactReference: {
        artifactId: artifact.artifactId, relation: "implementation_spec",
        required: true, versionPolicy: "fixed"
      }
    }));
    assert.equal(created.task.references.artifacts.length, 1);
    assert.equal(created.task.references.artifacts[0].artifactId, artifact.artifactId);
    assert.equal(created.task.references.artifacts[0].pinnedVersion, 1);
    assert.equal(created.task.references.artifacts[0].required, true);
    assert.deepEqual(
      (await f.service.getWorkerSession({ sessionId: "provider:artifact-reference" }, agent.agentId, created.task.id)).references,
      created.task.references
    );
    const replay = (await f.service.createWorkerSessionAndSession({ sessionId: "provider:artifact-reference" }, agent.agentId, {
      ...creation,
      title: "Referencedwork", idempotencyKey: "create:with-artifact",
      artifactReference: {
        artifactId: artifact.artifactId, relation: "implementation_spec",
        required: true, versionPolicy: "fixed"
      }
    }));
    assert.equal(replay.idempotentReplay, true);
    const recipient = f.store.getWorkerSession(created.task.id);
    assert.equal(created.task.references.artifacts[0].sessionId, recipient.legacy_session_id);
    assert.equal(f.store.listArtifactReferences({ sessionId: recipient.legacy_session_id }).length, 1);

    const otherProject = (await f.projectService.createProject({ name: "Other_Work", contributorAgentIds: [agent.agentId] }));
    const otherArtifact = await f.artifactService.create({ kind: "local_user", projectId: otherProject.id }, {
      title: "Other secret", content: "not visible"
    });
    const before = f.store.listWorkerSessionsByProject(project.id).length;
    (await assert.rejects(async () => (await f.service.createWorkerSession({ sessionId: "provider:artifact-reference" }, agent.agentId, {
      title: "Forbiddencrosswork", idempotencyKey: "create:cross-project",
      artifactReference: { artifactId: otherArtifact.artifactId }
    })), { code: "ARTIFACT_CROSS_PROJECT_FORBIDDEN" }));
    assert.equal(f.store.listWorkerSessionsByProject(project.id).length, before);
    (await assert.rejects(async () => (await f.service.createWorkerSession({ sessionId: "provider:artifact-reference" }, agent.agentId, {
      title: "MissingArtifact", idempotencyKey: "create:missing-artifact",
      artifactReference: { artifactId: "artifact:missing" }
    })), { code: "ARTIFACT_NOT_FOUND" }));

    const workerAgent = f.store.createAgent({ id: "agent:artifact-worker", name: "Artifact worker", role: "independentContributor" });
    (await f.projectService.updateProject(project.id, {
      contributorAgentIds: [agent.agentId, workerAgent.agentId]
    }));
    const source = (await f.projectService.createWorkerSession({ projectId: project.id, title: "Worker_source" }));
    session(f.store, f.core, {
      providerSessionId: "provider:artifact-worker", logicalSessionId: source.id,
      agentId: workerAgent.agentId, kind: "worker", projectId: project.id,
      workerSessionId: source.id, cwd: f.directory
    });
    f.store.db.run("UPDATE logical_sessions SET legacy_session_id=? WHERE session_kind='worker' AND logical_session_id=?", ["provider:artifact-worker", source.id]);
    const workerCreated = (await f.service.createWorkerSessionAndSession({ sessionId: "provider:artifact-worker" }, workerAgent.agentId, {
      agentId:workerAgent.agentId, ...taskCreationEvidence(f.store, { providerSessionId:"provider:artifact-worker",
        logicalSessionId:source.id,agentId:workerAgent.agentId,suffix:"worker-grant" }),
      title: "SameProjectArtifactpropagation",
      idempotencyKey: "create:same-work-artifact",
      artifactReference: { artifactId: artifact.artifactId }
    }));
    assert.equal(workerCreated.task.references.artifacts[0].artifactId, artifact.artifactId);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("Task creation validates Workspace file authority and returns durable file references", async () => {
  const f = await fixture();
  const outsideDirectory = await mkdtemp(join(tmpdir(), "corptie-file-reference-outside-"));
  try {
    const agent = f.store.createAgent({ id: "agent:file-reference", name: "File owner", role: "independentContributor" });
    const project = (await f.projectService.createProject({ name: "File_Work", contributorAgentIds: [agent.agentId] }));
    session(f.store, f.core, {
      providerSessionId: "provider:file-reference", logicalSessionId: "session:file-reference",
      agentId: agent.agentId, kind: "projectChat", projectId: project.id, cwd: f.directory
    });
    const filePath = join(f.directory, "implementation-plan.md");
    await writeFile(filePath, "local plan", "utf8");
    const metadata = { sessionId: "provider:file-reference" };
    const createWithFile = async input => f.service.createWorkerSessionAndSession(metadata, agent.agentId, {
      ...taskCreationEvidence(f.store, { providerSessionId: metadata.sessionId, logicalSessionId: "session:file-reference",
        agentId: agent.agentId, suffix: input.idempotencyKey }), agentId: agent.agentId, ...input
    });
    f.service.projectSessionStartApplicationService.start = async ({ workerSessionId }) => {
      session(f.store, f.core, { providerSessionId: `provider:file:${workerSessionId}`, logicalSessionId: workerSessionId,
        agentId: agent.agentId, kind: "worker", projectId: project.id, workerSessionId, cwd: f.directory });
      return { status: "ready", session: f.store.getSession(`provider:file:${workerSessionId}`) };
    };
    const created = (await createWithFile({
      title: "Filebackedwork", idempotencyKey: "create:with-file",
      fileReference: { path: filePath, relation: "test_plan", required: true }
    }));
    assert.equal(created.task.references.files.length, 1);
    assert.equal(created.task.references.files[0].path, await realpath(filePath));
    assert.equal(created.task.references.files[0].relation, "test_plan");
    assert.equal(created.task.references.files[0].required, true);
    assert.equal(created.task.references.files[0].byteLength, 10);
    assert.equal(
      (await f.service.getWorkerSession({ sessionId: "provider:file-reference" }, agent.agentId, created.task.id))
        .references.files[0].referenceId,
      created.task.references.files[0].referenceId
    );

    const outsidePath = join(outsideDirectory, "outside.md");
    await writeFile(outsidePath, "outside", "utf8");
    (await assert.rejects(async () => (await createWithFile({
      title: "Outsidefile", idempotencyKey: "create:outside-file", fileReference: { path: outsidePath }
    })), { code: "FILE_REFERENCE_FORBIDDEN" }));
    (await assert.rejects(async () => (await createWithFile({
      title: "Missingfile", idempotencyKey: "create:missing-file",
      fileReference: { path: join(f.directory, "missing.md") }
    })), { code: "FILE_REFERENCE_NOT_FOUND" }));
    (await assert.rejects(async () => (await createWithFile({
      title: "Ambiguousreference", idempotencyKey: "create:ambiguous",
      artifactReference: { artifactId: "artifact:any" }, fileReference: { path: filePath }
    })), { code: "TASK_REFERENCE_CONFLICT" }));
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
    await rm(outsideDirectory, { recursive: true, force: true });
  }
});

test("same-Project workers need an explicit read-only grant for private session attachments", async () => {
  const f = await fixture();
  try {
    const agentA = f.store.createAgent({ id: "agent:share-a", name: "Share A", role: "independentContributor" });
    const agentB = f.store.createAgent({ id: "agent:share-b", name: "Share B", role: "independentContributor" });
    const agentU = f.store.createAgent({ id: "agent:share-unrelated", name: "Unrelated", role: "independentContributor" });
    const project = (await f.projectService.createProject({
      name: "Shared_Artifacts", contributorAgentIds: [agentA.agentId, agentB.agentId, agentU.agentId]
    }));
    const projectA = (await f.projectService.createWorkerSession({ projectId: project.id, title: "Work_A" }));
    const projectB = (await f.projectService.createWorkerSession({ projectId: project.id, title: "Work_B" }));
    const unrelated = (await f.projectService.createWorkerSession({ projectId: project.id, title: "Unrelated" }));
    (await f.projectService.addDependency(projectB.id, projectA.id, "depends_on"));
    session(f.store, f.core, {
      providerSessionId: "provider:share-a", logicalSessionId: projectA.id,
      agentId: agentA.agentId, kind: "worker", projectId: project.id,
      workerSessionId: projectA.id, cwd: f.directory
    });
    session(f.store, f.core, {
      providerSessionId: "provider:share-b", logicalSessionId: projectB.id,
      agentId: agentB.agentId, kind: "worker", projectId: project.id,
      workerSessionId: projectB.id, cwd: f.directory
    });
    session(f.store, f.core, {
      providerSessionId: "provider:share-unrelated", logicalSessionId: unrelated.id,
      agentId: agentU.agentId, kind: "worker", projectId: project.id,
      workerSessionId: unrelated.id, cwd: f.directory
    });
    f.store.db.run("UPDATE logical_sessions SET legacy_session_id=? WHERE session_kind='worker' AND logical_session_id=?", ["provider:share-a", projectA.id]);
    f.store.db.run("UPDATE logical_sessions SET legacy_session_id=? WHERE session_kind='worker' AND logical_session_id=?", ["provider:share-b", projectB.id]);
    f.store.db.run("UPDATE logical_sessions SET legacy_session_id=? WHERE session_kind='worker' AND logical_session_id=?", ["provider:share-unrelated", unrelated.id]);
    const contextA = { actorId: agentA.agentId, sessionId: "provider:share-a", projectId: project.id, workerSessionId: projectA.id };
    const contextB = { actorId: agentB.agentId, sessionId: "provider:share-b", projectId: project.id, workerSessionId: projectB.id };
    const contextU = { actorId: agentU.agentId, sessionId: "provider:share-unrelated", projectId: project.id, workerSessionId: unrelated.id };
    const artifactA = await f.artifactService.create(contextA, {
      title: "A contract", content: "read-only from A", idempotencyKey: "artifact:a"
    });
    assert.equal(f.store.listArtifactReferences({ artifactId: artifactA.artifactId, sessionId: contextB.sessionId }).length, 0);
    assert.equal(artifactA.scope, "session");
    const denied = { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" };
    for (const context of [contextB, contextU])
      await assert.rejects(readPinnedArtifact(f.artifactService, context, artifactA, artifactA.references[0]), denied);
    assert.equal((await f.artifactService.list(contextB)).some(artifact => artifact.artifactId === artifactA.artifactId), false);
    assert.equal((await f.artifactService.search(contextB, "A contract")).results.length, 0);
    const artifactAVersion = artifactA.versions[0];
    await assert.rejects(f.artifactService.get(contextU, artifactA.artifactId, {
      version: artifactAVersion.version,
      contentHash: artifactAVersion.contentHash,
      turnExecutionId: `collaboration-artifact-turn:${++collaborationArtifactTurn}`
    }), denied);
    const sharedA = (await f.service.shareArtifact({ sessionId: "provider:share-a" }, agentA.agentId, {
      workerSessionId: projectB.id, artifactId: artifactA.artifactId,
      relation: "handoff", required: true, versionPolicy: "fixed"
    }));
    assert.equal(sharedA.access, "read_only");
    assert.equal(sharedA.reference.sessionId, contextB.sessionId);
    assert.equal(sharedA.reference.pinnedVersion, 1);
    assert.equal((await readPinnedArtifact(f.artifactService, contextB, artifactA, sharedA.reference)).content, "read-only from A");
    await assert.rejects(readPinnedArtifact(f.artifactService, contextU, artifactA, sharedA.reference), denied);
    const replay = (await f.service.shareArtifact({ sessionId: "provider:share-a" }, agentA.agentId, {
      workerSessionId: projectB.id, artifactId: artifactA.artifactId,
      relation: "handoff", required: true, versionPolicy: "fixed"
    }));
    assert.equal(replay.idempotentReplay, true);
    assert.equal(f.store.listArtifactReferences({ artifactId: artifactA.artifactId, sessionId: contextB.sessionId }).length, 1);
    await assert.rejects(() => f.artifactService.publishVersion(contextB, artifactA.artifactId, {
      content: "recipient mutation"
    }), { code: "ARTIFACT_NOT_FOUND" });
    (await assert.rejects(async () => (await f.service.shareArtifact({ sessionId: "provider:share-b" }, agentB.agentId, {
      workerSessionId: projectA.id, artifactId: artifactA.artifactId
    })), { code: "ARTIFACT_RESHARE_FORBIDDEN" }));
    (await assert.rejects(async () => (await f.service.shareArtifact({ sessionId: "provider:share-a" }, agentA.agentId, {
      workerSessionId: unrelated.id, artifactId: artifactA.artifactId
    })), { code: "TASK_OUTSIDE_SCOPE" }));

    const artifactB = await f.artifactService.create(contextB, {
      title: "B evidence", content: "read-only from B", idempotencyKey: "artifact:b"
    });
    await assert.rejects(readPinnedArtifact(f.artifactService, contextA, artifactB, artifactB.references[0]), denied);
    f.store.removeWorkerSessionDependency(projectB.id, projectA.id);
    assert.equal((await readPinnedArtifact(f.artifactService, contextB, artifactB, artifactB.references[0])).content, "read-only from B");
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("Assistant Chat without an Project cannot create and Tasks reject non-lifecycle statuses", async () => {
  const f = await fixture();
  try {
    const agent = f.store.createAgent({ id: "agent:assistant-chat", name: "Chat Agent", role: "independentContributor" });
    session(f.store, f.core, { providerSessionId: "provider:chat", logicalSessionId: "session:chat", agentId: agent.agentId, kind: "assistantChat", cwd: f.directory });
    (await assert.rejects(async () => (await f.service.createWorkerSession({ sessionId: "provider:chat" }, agent.agentId, {
      title: "Forbidden", idempotencyKey: "create:forbidden"
    })), { code: "COLLABORATION_CREATE_FORBIDDEN" }));

    const project = (await f.projectService.createProject({ name: "Project", contributorAgentIds: [agent.agentId] }));
    const source = (await f.projectService.createWorkerSession({ projectId: project.id, title: "Source" }));
    session(f.store, f.core, { providerSessionId: "provider:project", logicalSessionId: "session:project", agentId: agent.agentId, kind: "projectChat", projectId: project.id, cwd: f.directory });
    (await assert.rejects(async () => (await f.projectService.createWorkerSession({
      projectId: project.id, title: "Invalid_canceled_create", lifecycleState: "canceled"
    })), { code: "INVALID_LIFECYCLE_STATE" }));
    assert.throws(() => f.store.updateWorkerSession(source.id, { lifecycleState: "blocked" }), { code: "INVALID_LIFECYCLE_STATE" });
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("collaboration start delegates shared orchestration receipts and retries without creating another Task", async () => {
  const f = await fixture();
  try {
    const agent = f.store.createAgent({ id: "agent:starter", name: "Starter", role: "independentContributor" });
    const project = (await f.projectService.createProject({ name: "Start", contributorAgentIds: [agent.agentId] }));
    session(f.store, f.core, { providerSessionId: "provider:work-start", logicalSessionId: "session:work-start", agentId: agent.agentId, kind: "projectChat", projectId: project.id, cwd: f.directory });
    const metadata = { sessionId: "provider:work-start" };
    const created = (await f.service.createWorkerSession(metadata, agent.agentId, {
      title: "Retryablelaunch", agentId: agent.agentId, idempotencyKey: "create:retryable"
    }));

    f.service.projectSessionStartApplicationService.start = async () => {
      f.store.db.run(
        `UPDATE logical_sessions SET execution_status='start_failed' WHERE session_kind='worker' AND logical_session_id=?`,
        [created.task.id]
      );
      throw Object.assign(new Error("provider unavailable"), {
        code: "PROVIDER_UNAVAILABLE",
        receipt: {
          phase: "failed", workerSessionId: created.task.id, executionStatus: "start_failed",
          failureStage: "creatingSession", errorCode: "PROVIDER_UNAVAILABLE"
        }
      });
    };
    await assert.rejects(
      f.service.startWorkerSession(metadata, agent.agentId, {
        workerSessionId: created.task.id, assigneeAgentId: agent.agentId, providerId: "codex-app-server",
        idempotencyKey: "start:one", sourceSessionId: "session:work-start"
      }),
      (error) => error.code === "PROVIDER_UNAVAILABLE"
        && error.receipt?.workerSessionId === created.task.id
        && error.receipt?.executionStatus === "start_failed"
        && error.receipt?.failureStage === "creatingSession"
    );
    assert.equal(f.store.getWorkerSession(created.task.id).execution_status, "start_failed");
    assert.equal((await f.projectService.listWorkerSessionsByProject(project.id)).filter((item) => item.title === "Retryablelaunch").length, 1);

    f.service.projectSessionStartApplicationService.start = async () => {
      session(f.store, f.core, {
        providerSessionId: "provider:launched", logicalSessionId: created.task.id,
        agentId: agent.agentId, kind: "worker", projectId: project.id,
        workerSessionId: created.task.id, cwd: f.directory
      });
      f.store.db.run(
        "UPDATE logical_sessions SET legacy_session_id=?, execution_status='running', lifecycle_state='in_progress' WHERE session_kind='worker' AND logical_session_id=?",
        ["provider:launched", created.task.id]
      );
      return { status: "ready", session: { id: "provider:launched" } };
    };
    const started = await f.service.startWorkerSession(metadata, agent.agentId, {
      workerSessionId: created.task.id, assigneeAgentId: agent.agentId, providerId: "codex-app-server",
      idempotencyKey: "start:one", sourceSessionId: "session:work-start"
    });
    assert.equal(started.executionStatus, "running");
    assert.equal(started.session.sessionId, created.task.id);
    assert.equal(started.providerBinding.providerId, "codex-app-server");
    assert.equal(started.task.id, created.task.id);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});
