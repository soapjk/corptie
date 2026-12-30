import test from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { CollaborationCore } from "../src/collaboration/collaborationCore.mjs";
import { AsyncCorptieStore } from "../src/store/asyncCorptieStore.mjs";
import { AsyncArtifactService } from "../src/application/asyncArtifactService.mjs";
import { ClientInspectorAPI } from "../src/application/clientInspectorAPI.mjs";
import { ClientManagementSettings } from "../src/application/clientManagementSettings.mjs";
import { ClientResourceAPI } from "../src/application/clientResourceAPI.mjs";
import { createHash } from "node:crypto";
import { AsyncSceneApplicationService } from "../src/scenes/asyncSceneApplicationService.mjs";
import { AsyncMemoryOperationService } from "../src/application/asyncMemoryOperationService.mjs";
import { AsyncContextReadService } from "../src/application/asyncContextReadService.mjs";
import { contextReadDynamicTools, callContextReadDynamicTool } from "../src/application/contextReadDynamicTools.mjs";
import { HostToolCatalog } from "../src/application/hostToolCatalog.mjs";
import { ToolHostService } from "../src/application/toolHostService.mjs";
import { AsyncMemoryRecallService } from "../src/application/asyncMemoryRecallService.mjs";
import { AsyncMemoryExtractor } from "../src/application/asyncMemoryExtractor.mjs";
import { AsyncHubService } from "../src/application/asyncHubService.mjs";
import { AsyncSessionContextReferenceService } from "../src/application/asyncSessionContextReferenceService.mjs";
import { AsyncMemoryTopicService } from "../src/application/asyncMemoryTopicService.mjs";
import { KnowledgeEffectDispatcher } from "../src/application/knowledgeEffectDispatcher.mjs";
import { knowledgeCommand } from "../src/application/knowledgeCommandPort.mjs";

async function fixture({ memories = [], bindWorker = false, extraMessages = [], attachmentOwners = [] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "corptie-knowledge-boundary-"));
  const paths = { dbPath: join(directory, "corptie.sqlite"), configPath: join(directory, "config.json"), dataRoot: directory };
  const seed = new CorptieStore(paths);
  let store, artifacts;
  try {
    await seed.initialize({ initializeRuntimeIndexes: false });
    const agent = seed.createAgent({ id: "agent:knowledge", name: "Knowledge", role: "independentContributor" });
    for (const id of ["work:one", "work:two"]) seed.createProject({ id, name: id.replace(":", "_") });
    if (attachmentOwners.length) {
      for (const logicalSessionId of attachmentOwners) {
        seed.createOwnedSession({ logicalSessionId, projectId: "work:one", title: "Private attachment",
          sessionKind: "worker", agentId: agent.agentId, providerId: "test-provider" });
      }
    } else {
      seed.createWorkerSession({ id: "session:knowledge", projectId: "work:one", title: "Knowledge", mainAgentId: agent.agentId });
      seed.upsertSession({ id: "session:knowledge", title: "Knowledge", provider: "test-provider", sessionKind: "worker",
        status: "idle", agentId: agent.agentId, projectId: "work:one", workerSessionId: "session:knowledge" });
      seed.createLogicalSessionRoute({ logicalSessionId: "session:knowledge", legacySessionId: "session:knowledge",
        providerId: "test-provider", providerThreadId: "knowledge", boundCwd: directory });
      if (bindWorker) new CollaborationCore(seed).bindSession({ agentId: agent.agentId, sessionId: "session:knowledge" });
      for (const memory of memories) seed.createMemory(memory);
      seed.upsertSession({ id: "session:chat", title: "Chat", provider: "test-provider", sessionKind: "assistantChat", status: "idle", agentId: agent.agentId });
      seed.upsertTimelineItemProjection("session:knowledge", { id: "message:memory", type: "userMessage", text: "I prefer concise answers across all projects." });
      seed.appendSessionEvent({ eventId: "event:memory", sessionId: "session:knowledge", type: "SessionUserMessageCreated", producer: "user",
        source: { type: "desktop" }, payload: { message: { id: "message:memory", text: "I prefer concise answers across all projects." } } });
      for (const { id, text } of extraMessages) {
        seed.upsertTimelineItemProjection("session:knowledge", { id, type: "userMessage", text });
        seed.appendSessionEvent({ eventId: id, sessionId: "session:knowledge", type: "SessionUserMessageCreated", producer: "user",
          source: { type: "desktop" }, payload: { message: { id, text } } });
      }
    }
    const contentRoot = seed.layout.artifactsDirectory;
    await seed.close();
    store = new AsyncCorptieStore({ ...paths, readConcurrency: 1, startupTimeoutMs: 15000, writeTimeoutMs: 10000 });
    await store.initialize();
    artifacts = new AsyncArtifactService({ store, contentRoot });
    await artifacts.initialize({ performMaintenance: false });
    async function withWriter(change) {
      const writer = new CorptieStore({ ...paths, manageProcessEnvironment: false });
      try {
        await writer.initialize({resolveDataPath:false, performMigrations:false, initializeRuntimeIndexes:false});
        await change(writer);
      } finally { await writer.close({checkpoint:false}); }
    }
    const archiveWorker = () => withWriter(writer => writer.setWorkerSessionArchived("session:knowledge", true));
    return { directory, store, artifacts, contentRoot, withWriter, archiveWorker,
      local: { kind: "local_user", actorId: "user:test", projectId: "work:one" },
      worker: { actorId: agent.agentId, sessionId: "session:knowledge", projectId: "work:one", workerSessionId: "session:knowledge" },
      close: async () => { await artifacts.close(); await store.close(); await rm(directory, { recursive: true, force: true }); } };
  } catch (error) { await artifacts?.close(); await store?.close(); await seed.close().catch(() => {}); await rm(directory, { recursive: true, force: true }); throw error; }
}

function intercept(store, command) {
  return new Proxy(store, { get(target, property) {
    if (property === "command") return command;
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
}

test("context tools read and search through Tool Host without forwarding runtime objects to the database Worker", async () => {
  const f = await fixture();
  try {
    const service = new AsyncContextReadService({ store: f.store });
    const catalog = new HostToolCatalog([{
      id: "context-read",
      tools: contextReadDynamicTools,
      authorize: ({ metadata }) => Boolean(metadata?.sessionId),
      execute: input => callContextReadDynamicTool(service, input)
    }]);
    let bound = true;
    const context = {
      metadata: { sessionId: "session:chat" },
      revalidate() {
        if (!bound) throw Object.assign(new Error("Binding expired"), { code: "SESSION_TOOL_SCOPE_REQUIRED" });
        return context;
      }
    };
    const host = new ToolHostService({
      catalog,
      registry: {},
      resolveInvocation: input => ({ ...input, metadata: context.metadata, context })
    });
    const call = (tool, args) => host.execute({ tool, arguments: args, signal: new AbortController().signal });
    const search = await call("corptie_context_search", {
      target_project_id: "work:one", resource_types: ["session"], query: "Knowledge"
    });
    assert.equal(search.items.length, 1);
    const locator = search.items[0].readLocator;
    const overview = await call("corptie_context_read", { ...locator, section: "overview" });
    assert.equal(overview.item.title, "Knowledge");
    const messages = await call("corptie_context_read", { ...locator, query: "concise answers" });
    assert.ok(messages.items.some(item => item.text.includes("I prefer concise answers")));
    await assert.rejects(call("corptie_context_read", { ...locator, target_id: "session:missing" }),
      { code: "CONTEXT_RESOURCE_NOT_FOUND" });
    bound = false;
    await assert.rejects(call("corptie_context_read", locator), { code: "SESSION_TOOL_SCOPE_REQUIRED" });
  } finally { await f.close(); }
});

test("memory tools keep host callbacks outside the database Worker", async () => {
  const f = await fixture({ bindWorker: true });
  try {
    const service = new AsyncMemoryOperationService({ store: f.store, hubService: new AsyncHubService({ store: f.store }) });
    const call = (tool, args) => service.execute({ tool, actorId: f.worker.actorId, metadata: f.worker,
      arguments: args, context: { revalidate() {} } });
    const { memory } = await call("corptie_memory_remember", { scope: "project", content: "Worker regression", kind: "fact" });
    assert.equal(memory.ownerId, f.worker.projectId);
    const read = await call("corptie_memory_get", { memory_id: memory.id });
    assert.equal(read.memory.content, "Worker regression");
    const search = await call("corptie_memory_search", { intent: "Worker regression" });
    assert.ok(search.memories.some(item => item.id === memory.id));
  } finally { await f.close(); }
});

test("real Artifact worker stores multi-megabyte bytes on host and replays only committed identities", { timeout: 30000 }, async () => {
  const f = await fixture();
  try {
    const content = Buffer.alloc(2 * 1024 * 1024, 41);
    const created = await f.artifacts.create(f.local, { artifactId: "artifact:large", title: "Large", content, mimeType: "image/png" });
    assert.equal(f.store.db, undefined);
    const version = created.versions[0];
    assert.deepEqual(await readFile(join(f.contentRoot, version.storageKey)), content);
    const replay = await f.artifacts.create(f.local, { artifactId: "artifact:large", title: "Large", content, mimeType: "image/png" });
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.currentVersion, 1);
    const page = await f.artifacts.get(f.local, created.artifactId, { version: 1, contentHash: version.contentHash, format: "base64", limit: 8192, turnExecutionId: "turn:large" });
    assert.equal(page.range.byteLength, 8192);
    const duplicate = await f.artifacts.get(f.local, created.artifactId, { version: 1, contentHash: version.contentHash, format: "base64", limit: 8192, turnExecutionId: "turn:large" });
    assert.equal(duplicate.deduplicated, true);
    assert.equal(duplicate.turnBudget.uniqueBytesUsed, 8192);
  } finally { await f.close(); }
});

test("lost Artifact commit ACK reconciles the durable receipt without publishing twice", { timeout: 30000 }, async () => {
  const f = await fixture();
  let submissions = 0;
  const proxy = intercept(f.store, async (method, args, options) => {
    const result = await f.store.command(method, args, options);
    if (method === "commitArtifactMutation" && ++submissions === 1) throw Object.assign(new Error("ACK lost"), { code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true });
    return result;
  });
  const service = new AsyncArtifactService({ store: proxy, contentRoot: f.contentRoot });
  try {
    const created = await service.create(f.local, { artifactId: "artifact:ack", title: "ACK", content: "committed" });
    assert.equal(submissions, 1);
    assert.equal(created.currentVersion, 1);
    assert.equal(await readFile(join(f.contentRoot, created.versions[0].storageKey), "utf8"), "committed");
  } finally { await service.close(); await f.close(); }
});

test("desktop opens an HTML draft before and after preview while a Session stays pinned to v1", async t => {
  const f = await fixture({ bindWorker: true });
  t.after(() => f.close());
  const catalog = new ClientResourceAPI({ store: f.store, artifacts: f.artifacts });
  const identity = { deviceId: "local-macos" };
  const original = await f.artifacts.create(f.worker, { scope: "project", title: "Review.html",
    content: "<p>one</p>", mimeType: "text/html", idempotencyKey: "draft-to-open" });
  const id = original.artifactId;
  const content = "<p>two</p>" + " ".repeat(80000);
  await f.artifacts.publishVersion(f.local, id, { content, mimeType: "text/html", approvalStatus: "draft",
    expectedResourceVersion: original.resourceVersion });
  const detail = await catalog.detail(identity, id, 2);
  assert.deepEqual(detail.references.map(ref => ref.version), [1]);
  const referenceId = detail.references[0].id;
  const opened = await f.artifacts.localFile(f.local, id, { version: 2 });
  assert.equal(opened.referenceId, null);
  assert.equal(opened.mimeType, "text/html");
  assert.match(opened.path, /\.html$/);
  assert.equal(await readFile(opened.path, "utf8"), content);
  const page = await catalog.read(identity, id, new URLSearchParams({ version: "2", readId: "html-preview" }));
  assert.equal(page.complete, false);
  assert.ok(page.referenceId && page.referenceId !== referenceId);
  assert.deepEqual((await catalog.detail(identity, id, 2)).references, detail.references);
  assert.equal((await f.artifacts.localFile(f.local, id, { version: 2 })).path, opened.path);
  assert.equal((await f.artifacts.localFile(f.local, id, { version: 2, referenceId: page.referenceId })).path, opened.path);
  await assert.rejects(f.artifacts.localFile(f.local, id, { version: 2, referenceId }), { code: "ARTIFACT_VERSION_NOT_PINNED" });
  const pinned = await f.artifacts.localFile(f.local, id, { version: 1, referenceId });
  assert.equal(await readFile(pinned.path, "utf8"), "<p>one</p>");
  await f.artifacts.revokeReference(f.local, referenceId, "withdraw");
  await assert.rejects(f.artifacts.localFile(f.local, id, { version: 1, referenceId }), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
});

test("host file delivery and local imports send only descriptors through the SQLite Worker", { timeout: 30000 }, async () => {
  const f = await fixture({ bindWorker: true });
  const source = process.env.CORPTIE_TEST_ARTIFACT_FILE ?? join(f.directory, "sample.html");
  if (!process.env.CORPTIE_TEST_ARTIFACT_FILE) await writeFile(source, "a".repeat(850000));
  const size = (await stat(source)).size;
  const observed = [];
  const proxy = intercept(f.store, async (method, args, options) => {
    if (method === "prepareArtifactCreate") {
      assert.ok(Buffer.byteLength(JSON.stringify(args)) < 8192);
      assert.ok(!JSON.stringify(args).includes(source));
      observed.push(method);
    }
    return f.store.command(method, args, options);
  });
  const service = new AsyncArtifactService({ store: proxy, contentRoot: f.contentRoot });
  try {
    const file = await service.stageFile(f.worker, "sample.html");
    await copyFile(source, file.path);
    const request = { title: "sample.html", stagedFileId: file.file_id, idempotencyKey: "stage-worker" };
    const result = await service.create(f.worker, request);
    assert.equal(result.byteLength, size);
    await assert.rejects(stat(file.path), { code: "ENOENT" });
    const replay = await f.artifacts.create(f.worker, request);
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.link, result.link);
    const { receipt } = await service.importLocalFile(f.local, { path: source, idempotencyKey: "local-import" });
    assert.equal(receipt.byteLength, size);
    assert.equal(receipt.contentHash, result.contentHash);
    assert.equal((await stat(source)).size, size);
    assert.equal(observed.length, 2);
  } finally { await service.close(); await f.close(); }
});

test("private Mac PNG survives lost Worker ACK and paired page retries without changing its grant", { timeout: 30000 }, async () => {
  const owner = "logical:png-owner", peer = "logical:png-peer";
  const f = await fixture({ attachmentOwners: [owner, peer] });
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  const hash = createHash("sha256").update(bytes).digest("hex");
  let commits = 0;
  const proxy = intercept(f.store, async (method, args, options) => {
    const result = await f.store.command(method, args, options);
    if (method === "commitArtifactMutation" && ++commits === 1)
      throw Object.assign(new Error("lost ACK"), { committed: true, code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE" });
    return result;
  });
  const desktop = new AsyncArtifactService({ store: proxy, contentRoot: f.contentRoot });
  try {
    const path = join(f.directory, "fixture.png");
    await writeFile(path, bytes);
    const input = { path, title: "fixture.png", logicalSessionId: owner, visibility: "session_private",
      versionPolicy: "fixed", idempotencyKey: "desktop-png-request" };
    const { artifact, receipt } = await desktop.importLocalFile(f.local, input);
    const { artifactId, referenceId, version, contentHash } = artifact;
    assert.equal(receipt.contentHash, hash);
    assert.equal(contentHash, hash);
    assert.equal(version, 1);
    assert.ok(referenceId && artifactId);
    const replay = await desktop.importLocalFile(f.local, input);
    assert.equal(replay.artifact.idempotentReplay, true);
    assert.equal(replay.artifact.artifactId, artifactId);
    assert.equal(replay.artifact.referenceId, referenceId);
    assert.equal(replay.artifact.references.length, 1);
    assert.equal(replay.artifact.versions.length, 1);
    assert.equal(commits, 1);
    const inspector = new ClientInspectorAPI({ databaseStore: f.store, artifacts: f.artifacts });
    const read = (deviceId, target = owner) => inspector.read({ deviceId }, target, "artifact", {
      id: artifactId, version, contentHash, referenceId, readId: "same-png-page", offset: 0
    });
    for (const id of ["paired-ipad", "paired-iphone"]) {
      const page = await read(id);
      assert.equal(page.artifactId, artifactId);
      assert.equal(page.referenceId, referenceId);
      assert.equal(page.version, version);
      assert.equal(page.contentHash, hash);
      assert.deepEqual(Buffer.from(page.content, "base64"), bytes);
      assert.doesNotMatch(JSON.stringify(page), /sourcePath|storageKey|permissionSnapshot|providerBindingId/);
      const duplicate = await read(id);
      assert.equal(duplicate.readReceiptId, page.readReceiptId);
      assert.equal(duplicate.deduplicated, true);
    }
    await assert.rejects(read("paired-ipad", peer), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    const changed = Buffer.from(bytes);
    changed[changed.length - 1] ^= 1;
    await writeFile(path, changed);
    await assert.rejects(desktop.importLocalFile(f.local, input), { code: "ARTIFACT_IDEMPOTENCY_CONFLICT" });
    await f.artifacts.revokeReference(f.local, referenceId, "withdraw");
    await assert.rejects(read("paired-iphone"), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    await assert.rejects(desktop.importLocalFile(f.local, input), { code: "ARTIFACT_IDEMPOTENCY_STATE_INVALID" });
    assert.equal(commits, 1);
  } finally { await desktop.close(); await f.close(); }
});

test("Artifact publish rechecks session binding after host file I/O and recovery fences abandoned paths", { timeout: 30000 }, async () => {
  const f = await fixture();
  const publish = f.artifacts.publishPreparedFile.bind(f.artifacts);
  let path;
  f.artifacts.publishPreparedFile = async (file, bytes) => {
    path = file.finalPath;
    await publish(file, bytes);
    await f.archiveWorker();
  };
  try {
    await assert.rejects(f.artifacts.create(f.worker, { title: "Stale", content: "retained until fenced", idempotencyKey: "stale" }), { code: "ARTIFACT_SESSION_BINDING_INVALID" });
    assert.ok((await stat(path)).isFile());
    await f.artifacts.recoverContentOperations();
    await f.artifacts.childCleanup.drain();
    await assert.rejects(stat(path), { code: "ENOENT" });
    f.artifacts.publishPreparedFile = publish;
    const created = await f.artifacts.create(f.local, { title: "After refusal", content: "connection remains usable" });
    assert.equal(created.currentVersion, 1);
  } finally { await f.close(); }
});

test("Scene preview rolls back its savepoint inside the writer transaction before storing the token", { timeout: 30000 }, async () => {
  const f = await fixture();
  try {
    const scene = new AsyncSceneApplicationService({ store: f.store });
    await scene.createScene({ instanceId: "scene:boundary", templateId: "daily-checklist", name: "Boundary", timezone: "UTC" });
    await scene.bindSession("scene:boundary", "session:chat");
    const preview = await scene.previewCommand({ instanceId: "scene:boundary", sourceKind: "session", sourceSessionId: "session:chat",
      command: "createRecord", payload: { recordId: "list:boundary", recordType: "List", data: { title: "Boundary", archived: false } } });
    assert.equal(await scene.getRecord("scene:boundary", "list:boundary"), null);
    await scene.commitPreview(preview.previewToken, { idempotencyKey: "boundary-preview", sessionId: "session:chat" });
    assert.equal((await scene.getRecord("scene:boundary", "list:boundary")).data.title, "Boundary");
  } finally { await f.close(); }
});

test("turn recall completes if task metadata changes while memories are ranked", async () => {
  const f = await fixture();
  try {
    const recall = new AsyncMemoryRecallService({ store: f.store, hubService: {
      async rankMemory() {
        await f.withWriter(writer => writer.updateWorkerSession("session:knowledge", { autoTitleEnabled: false }));
        return [];
      }
    } });
    const { sessionId, projectId, workerSessionId } = f.worker;
    const result = await recall.turn("Find relevant context", { sessionId, projectId, workerSessionId }, { explicit: true });
    assert.deepEqual(result.memories, []);
    assert.equal(result.phase, "turn");
  } finally { await f.close(); }
});

test("Memory model output is rejected when session scope changes while the host model is running", { timeout: 30000 }, async () => {
  const f = await fixture();
  try {
    const extractor = new AsyncMemoryExtractor({ store: f.store, classifyMany: async events => {
      await f.archiveWorker();
      return [{ eventSequence: events[0].sequence, evidence: events[0].text, content: events[0].text,
        retention: { basis: "personal_preference", evidenceIndex: 0 },
        kind: "preference", scope: "global", scopeRationale: "Across all projects", rationale: "Durable preference",
        confidence: 0.99, conflict: false, primaryTopic: "communication" }];
    } });
    await assert.rejects(extractor.extractFromSession("session:knowledge"), error => ["MEMORY_SCOPE_MISMATCH", "INVALID_TASK_SESSION"].includes(error.code));
    assert.deepEqual((await f.store.readMemoryRecallSnapshot({})).memories, []);
  } finally { await f.close(); }
});

test("the database Worker admits a genuine habit and skips local requirements and stale proposals in the same batch", async () => {
  const f = await fixture({ extraMessages: [
    { id: "local", text: "For this release, show totals in the toolbar." },
    { id: "stale", text: "I'd like blue." }
  ] });
  try {
    const proxy = intercept(f.store, async (method, args, options) => {
      if (method === "commitMemoryExtraction") {
        const stale = args[0].args[0].validated.find(item => item.event.itemId === "stale");
        delete stale.retention; // An already-classified payload from before the policy change.
      }
      return f.store.command(method, args, options);
    });
    const extractor = new AsyncMemoryExtractor({ store: proxy, classifyMany: async events => events.map(event => {
      const range = { eventSequence: event.sequence, start: 0, end: event.text.length, quote: event.text };
      return { action: "create", eventSequence: event.sequence, evidenceRanges: [range], scopeEvidence: [range],
        retention: { basis: "personal_preference", evidenceIndex: 0 }, content: event.text, kind: "preference",
        scope: "global", rationale: "User preference", scopeRationale: "Across projects", confidence: 0.99,
        conflict: false, primaryTopic: "communication", deliveryMode: "applicable_preference", appliesTo: ["all"] };
    }) });
    const page = await extractor.extractPageFromSession(f.worker.sessionId);
    assert.deepEqual(page.memories.map(m => m.content), ["I prefer concise answers across all projects."]);
    assert.equal(await f.store.readMemoryExtractionProgress(f.worker.sessionId, false), page.nextSequence);
  } finally { await f.close(); }
});

const recallMessage = "integration conflict resolution";
const workerSessionMemory = { id: "memory:task", ownerType: "workerSession", ownerId: "session:knowledge",
  sourceSessionId: "session:knowledge", kind: "fact", content: recallMessage };

function recallWhileRanking(f, change) {
  const { sessionId, projectId, workerSessionId, actorId } = f.worker;
  const hub = new AsyncHubService({ store: f.store });
  const recall = new AsyncMemoryRecallService({ store: f.store, hubService: {
    async rankMemory(...args) {
      const ranked = await hub.rankMemory(...args);
      await change(ranked);
      return ranked;
    }
  } });
  return recall.turn(recallMessage, { sessionId, projectId, workerSessionId, agentId: actorId });
}

test("turn recall commits its selected Task memory when a background summary claims the same Task", { timeout: 30000 }, async () => {
  const f = await fixture({ memories: [workerSessionMemory] });
  const { workerSessionId, sessionId } = f.worker;
  try {
    const job = await f.store.workerSessionSummaryRequest(workerSessionId);
    assert.equal(job.status, "dirty");
    const version = (await f.store.getWorkerSession(workerSessionId)).ownership_revision;
    const result = await recallWhileRanking(f, async ranked => {
      assert.deepEqual(ranked.map(entry => entry.memory.id), [workerSessionMemory.id]);
      const claim = await f.store.workerSessionSummaryClaim(workerSessionId, "operation:concurrent-summary");
      assert.equal(claim?.basis.sessionID, sessionId);
      assert.ok((await f.store.getWorkerSession(workerSessionId)).ownership_revision > version);
    });
    assert.equal((await f.store.workerSessionSummaryGet(workerSessionId)).status, "running");
    assert.deepEqual(result.selectedIds, ["memory:task"]);
    const audit = await f.store.readMemoryRecallAuditPage({ sessionId });
    assert.deepEqual(audit.map(record => record.id), [result.id]);
  } finally { await f.close(); }
});

test("turn recall refuses reassignment and drops deleted worker memory during ranking", { timeout: 30000 }, async () => {
  const projectMemory = { id: "memory:project", ownerType: "project", ownerId: "work:one", kind: "fact", content: recallMessage };
  const f = await fixture({ memories: [workerSessionMemory, projectMemory] });
  const { sessionId, projectId, actorId } = f.worker;
  try {
    await f.store.createWorkerSession({ id: "session:two", projectId, title: "Two", mainAgentId: actorId });
    const result = await recallWhileRanking(f, async ranked => {
      assert.deepEqual(ranked.map(entry => entry.memory.id), [workerSessionMemory.id, projectMemory.id]);
      await assert.rejects(f.store.bindSessionToWorkerSession(sessionId, "session:two", projectId),
        { code: "SESSION_BINDING_CHANGED" });
      await f.withWriter(writer => writer.deleteMemory(workerSessionMemory.id));
    });
    assert.deepEqual(result.memories.map(memory => memory.id), [projectMemory.id]);
    const [audit] = await f.store.readMemoryRecallAuditPage({ sessionId });
    assert.equal(audit.id, result.id);
    assert.deepEqual(audit.candidateIds, [projectMemory.id]);
    assert.deepEqual(audit.selectedIds, [projectMemory.id]);
  } finally { await f.close(); }
});

test("resolving an unchanged file and a Session reference only reads their context", async () => {
  const f = await fixture();
  try {
    const path = join(f.directory, "context.txt");
    await writeFile(path, "private content");
    let changes = 0;
    const refs = new AsyncSessionContextReferenceService({ store: f.store, onChanged: () => { changes++; } });
    await refs.create("session:chat", { targetType: "localFile", locator: path });
    await refs.create("session:chat", { targetType: "session", targetId: "session:knowledge" });
    const first = await refs.resolve("session:chat");
    const previous = changes;
    assert.match(first.prompt, /User: I prefer concise answers/);
    assert.doesNotMatch(first.prompt, /private content/);
    assert.equal((await refs.resolve("session:chat")).prompt, first.prompt);
    assert.equal(changes, previous);
    await writeFile(path, "changed contents");
    await refs.resolve("session:chat");
    assert.equal(changes, previous + 1);
  } finally { await f.close(); }
});

test("a delayed local reference refresh cannot recreate a deleted reference and notifications remain durable", { timeout: 30000 }, async () => {
  const f = await fixture();
  try {
    const path = join(f.directory, "context.txt"); await writeFile(path, "private context");
    const refs = new AsyncSessionContextReferenceService({ store: f.store, onChanged: () => { throw new Error("offline notification sink"); } });
    const reference = await refs.create("session:chat", { targetType: "localFile", locator: path });
    let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    refs.stat = async file => { entered(); await new Promise(resolve => { release = resolve; }); return stat(file); };
    const refreshing = refs.refresh("session:chat", reference.referenceId);
    const rejection = assert.rejects(refreshing, error => ["CONTEXT_REFERENCE_NOT_FOUND", "CONTEXT_REFERENCE_CHANGED"].includes(error.code));
    await started; await refs.delete("session:chat", reference.referenceId); release(); await rejection;
    assert.deepEqual(await refs.list("session:chat"), []);
    assert.ok((await f.store.readPendingKnowledgeEffects()).some(value => value.kind === "context-reference-changed"));
  } finally { await f.close(); }
});

test("unknown Knowledge writes without an available receipt never replay", async () => {
  let calls = 0;
  const error = Object.assign(new Error("unknown"), { code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true });
  const store = { command: async () => { calls++; throw error; }, readKnowledgeOperationReceipt: async () => null };
  await assert.rejects(knowledgeCommand(store, "commitMemoryRecall", [{}]), value => value === error);
  assert.equal(calls, 1);
  assert.equal(typeof error.operationId, "string");
});


test("a newer topic request fences a late model response and close drains the host flight", async () => {
  let profile = null, version = 0, reservation, release, entered;
  const enteredModel = new Promise(resolve => { entered = resolve; });
  const committed = [];
  const session = { id: "session:topic" };
  const store = {
    query() {},
    readMemoryTopicSnapshot: async () => ({ session, scopeProof: "scope:stable", profile,
      profileHash: String(version), idle: true, project: null, taskTitle: "" }),
    command: async (method, [{ args: [input] }]) => {
      if (method === "reserveMemoryTopicRequest") { reservation = input.requestId; return true; }
      assert.equal(method, "commitMemoryTopicProfile");
      if (input.requestId !== reservation || input.expectedProfileHash !== String(version)) return null;
      profile = structuredClone(input.profile); version++; committed.push(profile);
      return { profile, profileHash: String(version) };
    }
  };
  const topics = new AsyncMemoryTopicService({ store, classify: async ({ message }) => {
    if (message === "old request") { entered(); await new Promise(resolve => { release = resolve; }); }
    return { topics: ["programming"], contexts: ["development"], keywords: [message] };
  } });
  try {
    await topics.requestUpdate(session, "old request");
    const old = topics.flushPending(session.id);
    await enteredModel;
    await topics.requestUpdate(session, "new request");
    const latest = topics.flushPending(session.id);
    release();
    await Promise.all([old, latest]);
    assert.equal(profile.lastMessage, "new request");
    assert.deepEqual(profile.keywords, ["new request"]);
    assert.equal(committed.some(value => value.keywords?.includes("old request")), false);
  } finally { release?.(); await topics.close(); }
  assert.equal(topics.inFlight.size, 0);
});

test("Knowledge effects remain durable after callback failure and are acknowledged only after success", async () => {
  const rows = [{ effectId: "effect:one", owner: "knowledge", kind: "memory-sources-changed",
    rows: [{ sessionId: "session:one", itemId: "message:one" }] }];
  let attempts = 0, acknowledgements = 0;
  const dispatcher = new KnowledgeEffectDispatcher({
    store: { readPendingKnowledgeEffects: async () => [...rows], acknowledgeKnowledgeEffect: async id => {
      assert.equal(id, "effect:one"); acknowledgements++; rows.length = 0;
    } },
    onMemorySourcesChanged: async () => { if (++attempts === 1) throw new Error("sink unavailable"); }
  });
  try {
    assert.equal((await dispatcher.drain()).processed, 0);
    assert.equal(acknowledgements, 0); assert.equal(rows.length, 1);
    assert.equal((await dispatcher.drain()).processed, 1);
    assert.equal(acknowledgements, 1); assert.equal(rows.length, 0);
  } finally { await dispatcher.close(); }
});

test("unknown Artifact commit with unavailable reconciliation keeps referenced bytes", { timeout: 30000 }, async () => {
  const f = await fixture();
  let committed, writes = 0;
  const proxy = new Proxy(f.store, { get(target, property) {
    if (property === "readKnowledgeOperationReceipt") return async () => { throw new Error("reader unavailable"); };
    if (property === "command") return async (method, args, options) => {
      const result = await target.command(method, args, options);
      if (method === "commitArtifactMutation") {
        writes++; committed = result;
        throw Object.assign(new Error("ACK lost"), { code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true });
      }
      return result;
    };
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const service = new AsyncArtifactService({ store: proxy, contentRootResolver: () => f.contentRoot });
  try {
    await service.initialize({ performMaintenance: false });
    await assert.rejects(service.create(f.local, { title: "Committed without ACK", content: "keep these bytes" }), { code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true });
    assert.equal(writes, 1);
    const path = join(f.contentRoot, committed.versions[0].storageKey);
    assert.equal(await readFile(path, "utf8"), "keep these bytes");
    await f.artifacts.recoverContentOperations();
    await f.artifacts.childCleanup.drain();
    assert.equal(await readFile(path, "utf8"), "keep these bytes");
    assert.equal((await f.artifacts.present({ artifactId: committed.artifactId })).currentVersion, 1);
  } finally { await service.close(); await f.close(); }
});


test("large documents stay out of search jobs and Worker requests", { timeout: 30000 }, async () => {
  const f = await fixture();
  let largestRequest = 0;
  const proxy = intercept(f.store, async (method, args, options) => {
    largestRequest = Math.max(largestRequest, Buffer.byteLength(JSON.stringify(args)));
    return f.store.command(method, args, options);
  });
  const service = new AsyncArtifactService({ store: proxy, contentRoot: f.contentRoot });
  try {
    const body = "ordinary document content ".repeat(14000) + " rareboundaryneedle";
    const created = await service.create(f.local, { title: "Full text", content: body });
    await f.store.drainArtifactIndexJobs();
    const matches = await service.search(f.local, "rareboundaryneedle");
    assert.equal(matches.count, 0);
    assert.ok((await service.search(f.local, "Full text")).results.some(value => value.artifact.artifactId === created.artifactId));
    assert.ok(largestRequest < 64 * 1024);
  } finally { await service.close(); await f.close(); }
});

test("pausing Knowledge effects drains the active callback and prevents new database reads", async () => {
  let release, entered, reads = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const rows = [{ effectId: "effect:pause", owner: "knowledge", kind: "context-reference-changed", sessionId: "session:one" }];
  const dispatcher = new KnowledgeEffectDispatcher({
    store: { readPendingKnowledgeEffects: async () => { reads++; return [...rows]; },
      acknowledgeKnowledgeEffect: async () => { rows.length = 0; } },
    onContextReferencesChanged: async () => { entered(); await new Promise(resolve => { release = resolve; }); }
  });
  try {
    const active = dispatcher.drain(); await started;
    let paused = false;
    const pause = dispatcher.pause().then(() => { paused = true; });
    await dispatcher.drain();
    assert.equal(reads, 1); assert.equal(paused, false);
    release(); await Promise.all([active, pause]);
    assert.equal(paused, true);
    await dispatcher.drain(); assert.equal(reads, 1);
    dispatcher.resume(); await dispatcher.drain(); assert.equal(reads, 2);
  } finally { release?.(); await dispatcher.close(); }
});

test("local memory history binds rollback to its current owner, audit record and version", async () => {
  const f = await fixture();
  try {
    const api = new ClientManagementSettings({store:f.store});
    const create = {ownerType:"project",ownerId:"work:one",kind:"fact",content:"first version",
      requestId:"51be86ac-198a-4988-a886-e5ee87c458d6"};
    const write = (path,body) => api.write(path,body,"desktop",()=>{},true);
    await assert.rejects(api.write(["memory"],create,"paired",()=>{}),{code:"LOCAL_USER_REQUIRED"});
    const {id} = await write(["memory"],create);
    assert.deepEqual(await write(["memory"],create),{id});
    const list = () => api.read(["memory"],new URLSearchParams({ownerType:"project",ownerId:"work:one",kind:"fact",trustLevel:"trusted"}),true);
    const start = await list();
    assert.equal(start.items.length,1);
    assert.equal(start.items[0].id,id);
    await write(["memory",id],{action:"edit",content:"changed",expectedVersion:start.items[0].version});
    await assert.rejects(api.read(["memory",id],new URLSearchParams()),{code:"LOCAL_USER_REQUIRED"});
    const history = await api.read(["memory",id],new URLSearchParams(),true);
    const entry = history.history.find(a=>a.action==="update");
    assert.equal(entry.previousContent,"first version");
    assert.doesNotMatch(JSON.stringify(history),/actorId|source_json|before_json|user:device/);
    const rollback = {auditId:entry.id,confirmed:true,expectedVersion:history.version};
    const path = ["memory",id,"rollback"];
    await assert.rejects(write(path,{...rollback,confirmed:false}),{code:"INVALID_SETTINGS_INPUT"});
    await assert.rejects(write(path,{...rollback,expectedVersion:start.items[0].version}),{code:"MEMORY_VERSION_CONFLICT"});
    const other = await write(["memory"],{...create,content:"another record",requestId:"ece8adea-dc5a-4077-b2b6-482a70f7b241"});
    await assert.rejects(write(["memory",other.id,"rollback"],{...rollback,expectedVersion:1}),{code:"MEMORY_AUDIT_NOT_ROLLBACKABLE"});
    await write(path,rollback);
    const restored = (await list()).items.find(row=>row.id===id);
    assert.equal(restored.content,"first version");
    assert.ok(restored.version > history.version);
    await assert.rejects(write(path,rollback),{code:"MEMORY_VERSION_CONFLICT"});
  } finally { await f.close(); }
});

test("archived cleanup stamp changes on restore and archived targets never enter batch cleanup", async () => {
  const f = await fixture();
  try {
    const owner = "session:knowledge";
    const targets = [{logicalSessionId:owner,workerSessionId:owner}];
    const read = intent => f.store.readSessionCleanupCandidates("work:one", targets, "", intent);
    await f.archiveWorker();
    const [preview] = await read("single");
    assert.equal(preview.archived,true);
    assert.deepEqual(await read("batch"),[]);
    await f.withWriter(store=>store.setWorkerSessionArchived(owner,false));
    const [restored] = await read("single");
    assert.equal(restored.archived,false);
    assert.notEqual(preview.stamp,restored.stamp);
  } finally { await f.close(); }
});

test("local memory merge, undo and recall guards run inside the worker transaction", async () => {
  const f = await fixture();
  try {
    const api = new ClientManagementSettings({store:f.store});
    const write = (path,body) => api.write(path,body,"desktop",()=>{},true);
    const scope = {ownerType:"project",ownerId:"work:one"};
    const list = async (status="active") => (await api.read(["memory"],new URLSearchParams({...scope,status}),true)).items;
    const first = await write(["memory"],{...scope,kind:"fact",content:"one",requestId:"54a11dc1-358b-482e-88b7-aad6a16620d4"});
    const second = await write(["memory"],{...scope,kind:"fact",content:"two",requestId:"0b4106ee-b92d-4967-8957-b6885fa868ef"});
    const disabled = ["memory",first.id,"restore"];
    const start = (await list()).find(item=>item.id===first.id);
    await write(["memory",first.id],{action:"revoke",expectedVersion:start.version});
    const [paused] = await list("revoked");
    assert.equal(paused.id,first.id);
    assert.equal(paused.revoked,true);
    assert.equal((await list()).length,1);
    const restore = {confirmed:true,expectedVersion:paused.version};
    await assert.rejects(api.read(["memory"],new URLSearchParams({status:"revoked"})),{code:"INVALID_SETTINGS_INPUT"});
    await assert.rejects(api.write(disabled,restore,"paired",()=>{}),{code:"LOCAL_USER_REQUIRED"});
    await assert.rejects(write(disabled,{...restore,expectedVersion:start.version}),{code:"MEMORY_VERSION_CONFLICT"});
    await write(disabled,restore);
    await assert.rejects(write(disabled,restore),{code:"MEMORY_VERSION_CONFLICT"});
    assert.equal((await list("revoked")).length,0);
    const rows = await list();
    const sources = [first.id,second.id].map(id=>({id,expectedVersion:rows.find(row=>row.id===id).version}));
    const path = ["memory",first.id,"merge"];
    const merge = {sources,content:"one and two",confirmed:true,requestId:"f11d4491-340b-4038-b3a3-315bfecc2ed2"};
    await assert.rejects(api.write(path,merge,"paired",()=>{}),{code:"LOCAL_USER_REQUIRED"});
    await assert.rejects(write(path,{...merge,sources:[sources[0],sources[0]]}),{code:"INVALID_SETTINGS_INPUT"});
    await assert.rejects(write(path,{...merge,sources:[sources[0],{...sources[1],expectedVersion:999}]}),{code:"MEMORY_VERSION_CONFLICT"});
    assert.equal((await list()).length,2);
    const result = await write(path,merge);
    assert.deepEqual(await write(path,merge),result);
    const all = await list();
    assert.equal(all.length,1);
    assert.equal(all[0].id,result.id);
    assert.equal(all[0].sourceType,"consolidated");
    const history = await api.read(["memory",result.id],new URLSearchParams(),true);
    const auditId = history.history.find(row=>row.canUndoMerge).id;
    const undo = {auditId,expectedVersion:history.version,confirmed:true};
    const target = ["memory",result.id,"undo-merge"];
    await assert.rejects(write(["memory",second.id,"undo-merge"],undo),{code:"MEMORY_VERSION_CONFLICT"});
    await assert.rejects(write(target,{...undo,expectedVersion:999}),{code:"MEMORY_VERSION_CONFLICT"});
    await write(target,undo);
    await assert.rejects(write(target,undo),{code:"MEMORY_VERSION_CONFLICT"});
    assert.deepEqual((await list()).map(item=>item.content).sort(),["one","two"]);
    assert.equal((await list("revoked")).length,0);
  } finally { await f.close(); }
});
