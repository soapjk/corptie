import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import os from "node:os";
import test from "node:test";
import { ArtifactService } from "../src/application/artifactService.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

test("same Agent parallel Workers read project Artifacts but mutate only exact Session bindings", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "corptie-parallel-worker-"));
  const store = new CorptieStore({ dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json") });
  try {
    await store.initialize();
    const agent = store.createAgent({ name: "Shared Worker", provider: "codex-app-server" });
    store.createProject({ id: "work:parallel", name: "Parallel", contributorAgentIds: [agent.agentId] });
    for (const suffix of ["a", "b"]) {
      store.createWorkerSession({
        id: `session:${suffix}`, projectId: "work:parallel",
        title: `Project-${suffix}`, mainAgentId: agent.agentId
      });
      store.upsertSession({
        id: `session:${suffix}`, title: `Session ${suffix}`, provider: "codex-app-server",
        status: "running", sessionKind: "worker", agentId: agent.agentId,
        projectId: "work:parallel", workerSessionId: `session:${suffix}`
      });
      store.bindSessionToWorkerSession(`session:${suffix}`, `session:${suffix}`, "work:parallel");
      store.createLogicalSessionRoute({
        logicalSessionId: `session:${suffix}`, legacySessionId: `session:${suffix}`,
        providerId: "codex-app-server", providerThreadId: `thread:${suffix}`,
        providerSessionId: `native:${suffix}`, boundCwd: directory, sessionName: suffix
      });
    }
    const service = new ArtifactService({ store, contentRoot: join(directory, "artifacts") });
    await service.initialize();
    const context = (suffix) => ({
      actorId: agent.agentId, sessionId: `session:${suffix}`,
      projectId: "work:parallel", workerSessionId: `session:${suffix}`
    });
    const artifactA = await service.create(context("a"), {
      title: "A only", content: "a", idempotencyKey: "artifact-a"
    });
    const artifactB = await service.create(context("b"), {
      title: "B only", content: "b", idempotencyKey: "artifact-b"
    });
    let turn = 0;
    const pinned = (artifact) => ({
      version: 1,
      contentHash: artifact.versions[0].contentHash,
      referenceId: artifact.references[0].referenceId,
      turnExecutionId: `turn:parallel:${++turn}`
    });
    store.updateAgent(agent.agentId, { currentSessionId: "session:a" });
    assert.equal((await service.get(context("a"), artifactA.artifactId, pinned(artifactA))).content, "a");
    assert.equal((await service.get(context("b"), artifactB.artifactId, pinned(artifactB))).content, "b");
    const denied = { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" };
    for (const [reader, peer] of [["a", artifactB], ["b", artifactA]]) {
      const request = pinned(peer);
      await assert.rejects(service.get(context(reader), peer.artifactId, request), denied);
      await assert.rejects(service.get(context(reader), peer.artifactId, { ...request, referenceId: undefined }), denied);
    }
    const shared = await service.create(context("a"), {
      title: "Project evidence", scope: "project", content: "shared", idempotencyKey: "project-evidence"
    });
    const request = pinned(shared);
    await assert.rejects(service.get(context("b"), shared.artifactId, request), denied);
    const page = await service.get(context("b"), shared.artifactId, { ...request, referenceId: undefined });
    assert.equal(page.content, "shared");
    assert.notEqual(page.referenceId, request.referenceId);
    await assert.rejects(() => service.updateMetadata(context("a"), artifactB.artifactId, { title: "forbidden" }), { code: "ARTIFACT_READ_ONLY" });
    await assert.rejects(() => service.updateMetadata(context("b"), artifactA.artifactId, { title: "forbidden" }), { code: "ARTIFACT_READ_ONLY" });
    store.updateAgent(agent.agentId, { currentSessionId: "session:b" });
    assert.equal((await service.get(context("a"), artifactA.artifactId, pinned(artifactA))).content, "a");
    assert.equal((await service.get(context("b"), artifactB.artifactId, pinned(artifactB))).content, "b");
    assert.throws(() => store.db.run("UPDATE logical_sessions SET legacy_session_id = NULL WHERE logical_session_id = 'session:a'"),
      /WORKER_SESSION_PROJECTION_IMMUTABLE/);
    store.db.run("UPDATE logical_sessions SET routing_version=routing_version+1 WHERE logical_session_id='session:a'");
    await assert.rejects(() => service.get(context("a"), artifactA.artifactId, pinned(artifactA)), {
      code: "ARTIFACT_SESSION_BINDING_INVALID"
    });
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
