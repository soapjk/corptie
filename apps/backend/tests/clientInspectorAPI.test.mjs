import { migrateWorkerFixture } from "./helpers/sessionIdentityFixture.mjs";
import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ClientSessionAPI } from "./helpers/clientSessionTestAPI.mjs";
import { ClientInspectorAPI } from "../src/application/clientInspectorAPI.mjs";

const identity = { deviceId: "test-device" };
test("paired devices can replace and check file references without broadening the command contract", async () => {
  const f = await fixture();
  try {
    const calls = [];
    f.inspector.references.update = async (...args) => { calls.push(args); return { referenceId: "ref" }; };
    f.inspector.references.refresh = async (...args) => { calls.push(args); return { referenceId: "ref", status: "available" }; };
    const input = { requestId: "replace-local-path", action: "reference.update",
      fields: { id: "ref", locator: "/tmp/中文报告.docx" } };
    assert.equal((await f.inspector.command(f.api, identity, "s", input)).status, "completed");
    assert.deepEqual(calls[0], ["s", "ref", { locator: "/tmp/中文报告.docx" }]);
    const refresh = { requestId: "check-local-path", action: "reference.refresh", fields: { id: "ref" } };
    assert.equal((await f.inspector.command(f.api, identity, "s", refresh)).status, "completed");
    assert.deepEqual(calls[1], ["s", "ref"]);
    assert.throws(() => f.inspector.command(f.api, identity, "s", { ...input,
      requestId: "reject-permissions", fields: { ...input.fields, sandbox: "danger-full-access" } }),
    { code: "INVALID_INSPECTOR_COMMAND" });
  } finally { await f.close(); }
});
test("turn details and trace reject an execution belonging to another Session", async () => {
  const inspector = new ClientInspectorAPI({
    databaseStore: { readClientInspectorScope: () => ({ sessionId: "s", logicalSessionId: "logical:s" }) },
    observability: {
      summary: id => ({ identity: { logicalSessionId: id === "owned" ? "logical:s" : "logical:other", turnExecutionId: id } }),
      spans: id => ({ items: [id] })
    }
  });
  assert.equal((await inspector.read(identity, "logical:s", "turn", { id: "owned" })).identity.turnExecutionId, "owned");
  assert.deepEqual(await inspector.read(identity, "logical:s", "trace", { id: "owned" }), { items: ["owned"] });
  for (const resource of ["turn", "trace"]) {
    await assert.rejects(inspector.read(identity, "logical:s", resource, { id: "foreign" }), { code: "TURN_NOT_CURRENT" });
  }
});

test("Worktree Detail reads stay bound to the authorized Session, not supplied IDs", async () => {
  const f = await fixture();
  try {
    f.inspector.readSessionWorktree = id => ({ attached: true, id });
    assert.deepEqual(await f.inspector.read(identity, "s", "session-worktree", { worktreeId: "other" }), { attached: true, id: "s" });
    await assert.rejects(f.inspector.read(identity, "missing", "session-worktree"), { code: "SESSION_NOT_FOUND" });
  } finally { await f.close(); }
});
async function fixture(historyId) {
  const dir = await mkdtemp(join(tmpdir(), "corptie-inspector-"));
  const store = new CorptieStore({ dbPath: join(dir, "db.sqlite"), configPath: join(dir, "config.json") });
  await store.initialize({ performMigrations: !historyId, initializeRuntimeIndexes: !historyId });
  const historical = historyId && migrateWorkerFixture(store, { sessionId: historyId, provider: "codex-app-server" });
  store.createAgent({ id: "agent:test", name: "Test" });
  store.createProject({ id: "work:test", name: "Test", contributorAgentIds: ["agent:test"] });
  store.createSession({ id: "s", projectId: "work:test", title: "Test", sessionKind: "projectChat", agentId: "agent:test" });
  const calls = [];
  const inspector = new ClientInspectorAPI({ store, databaseStore: projectWorkspaceTestStore(store), resolveSession: sessionId => ({ sessionId, logicalSessionId: sessionId }),
    references: { list: () => [], create: async (id, fields) => { calls.push([id, fields]); return { id: "ref" }; } },
    artifacts: { list: () => [], get: async (...args) => args },
    schedules: { list: () => [] }, providers: () => [], observability: { latestSummary: () => null, summary: () => null } });
  const api = new ClientSessionAPI({ store: projectWorkspaceTestStore(store), inspector });
  return { store, inspector, api, calls, historical, close: async () => { await store.close(); await rm(dir, { recursive: true, force: true }); } };
}
test("section failures are not projected as empty successful results", async () => {
  const f = await fixture();
  try {
    f.inspector.references.list = () => { throw Object.assign(new Error(), { code: "REFERENCE_FAILED" }); };
    const snapshot = await f.inspector.snapshot(identity, "s");
    assert.equal(snapshot.errors.references, "REFERENCE_FAILED");
    assert.equal(Object.hasOwn(snapshot.sections, "references"), false);
    assert.deepEqual(snapshot.sections.providers, []);
    await assert.rejects(() => f.inspector.snapshot(identity, "missing"), { code: "SESSION_NOT_FOUND" });
  } finally { await f.close(); }
});
test("paired-device Detail reads active schedules with the scheduler actor and reports denied reads", async () => {
  const f = await fixture();
  try {
    f.inspector.schedules.list = (options, actor) => {
      assert.deepEqual(options, { logicalSessionId: "s", status: "active" });
      assert.deepEqual(actor, { type: "user", id: "user:paired-device:test-device" });
      return [{ automationId: "scheduled:one", status: "active", name: "Next check" }];
    };
    const active = await f.inspector.snapshot(identity, "s");
    assert.equal(active.sections.schedules[0].automationId, "scheduled:one");
    assert.equal(f.inspector.scope("s", identity).actor.id, "client-device:test-device");
    f.inspector.schedules.list = () => { throw Object.assign(new Error("denied"), { code: "AUTHORIZATION_REVOKED" }); };
    const denied = await f.inspector.snapshot(identity, "s");
    assert.equal(denied.errors.schedules, "AUTHORIZATION_REVOKED");
    assert.equal(Object.hasOwn(denied.sections, "schedules"), false);
  } finally { await f.close(); }
});
test("task Detail snapshot omits retired definition fields on both clients", async () => {
  const f = await fixture();
  try {
    const task = f.store.createWorkerSession({ projectId: "work:test", title: "Task",
        mainAgentId: "agent:test" });
    f.store.createSession({ id: task.id, title: "Worker", projectId: "work:test", workerSessionId: task.id, sessionKind: "worker", agentId: "agent:test" });
    const snapshot = await f.inspector.snapshot(identity, task.id);
    assert.equal(snapshot.workerSessionId, task.id);
    assert.equal(Object.hasOwn(snapshot.taskDefinition, "description"), false);
    assert.equal(Object.hasOwn(snapshot.taskDefinition, "acceptanceCriteria"), false);
    assert.equal(Object.hasOwn(snapshot.taskDefinition, "verificationCriteria"), false);
    assert.equal(snapshot.taskDefinition.revision, task.revision);
    assert.equal(snapshot.taskDefinition.autoTitleEnabled, true);
    assert.throws(() => f.store.updateWorkerSession(task.id, { autoTitleEnabled: "false" }), { code: "INVALID_FIELD_TYPE" });
    f.store.updateWorkerSession(task.id, { autoTitleEnabled: false });
    assert.equal((await f.inspector.snapshot(identity, task.id)).taskDefinition.autoTitleEnabled, false);
    assert.equal(f.store.getWorkerSession(task.id).auto_title_enabled, 0);
    const projectSnapshot = await f.inspector.snapshot(identity, "s");
    assert.equal(projectSnapshot.sections.focusTasks[0].id, task.id);
    assert.equal(projectSnapshot.sections.focusTasks[0].taskRevision, task.revision);
  } finally { await f.close(); }
});
test("mobile Detail recall snapshot includes the selected memory content", async () => {
  const f = await fixture();
  try {
    const memory = f.store.createMemory({ ownerType: "project", ownerId: "work:test", kind: "fact",
      content: "Original recall context", sourceType: "user", trustLevel: "trusted", promotionStatus: "active" });
    f.store.createMemoryRecallAudit({ sessionId: "s", phase: "turn", mode: "lightweight",
      reason: "routine_context", candidateIds: [memory.id], selectedIds: [memory.id],
      diagnostics: { selectedEntries: [{ id: memory.id, kind: "fact", content: "Original recall context",
        ownerType: "project", ownerId: "work:test", snapshotAtRecall: true }] } });
    f.store.updateMemory(memory.id, { content: "Changed later" });
    const snapshot = await f.inspector.snapshot(identity, "s");
    assert.equal(snapshot.sections.recalls[0].selectedEntries[0].content, "Original recall context");
    assert.equal(snapshot.sections.recalls[0].selectedEntries[0].snapshotAtRecall, true);
  } finally { await f.close(); }
});
test("commands share durable receipts, reject field injection and never replay side effects", async () => {
  const f = await fixture();
  try {
    const input = { requestId: "reference-create-123", action: "reference.create", fields: { targetType: "project", targetId: "work:test" } };
    const result = await f.inspector.command(f.api, identity, "s", input);
    assert.equal(result.status, "completed"); assert.equal(result.kind, "inspector:reference.create");
    await f.inspector.command(f.api, identity, "s", input); assert.equal(f.calls.length, 1);
    await assert.rejects(async () => f.inspector.command(f.api, identity, "s", { ...input, fields: { ...input.fields, targetId: "elsewhere" } }), { code: "IDEMPOTENCY_CONFLICT" });
    assert.throws(() => f.inspector.command(f.api, identity, "s", { ...input, fields: { actorId: "session:other" } }), { code: "INVALID_INSPECTOR_COMMAND" });
    f.inspector.references.create = async () => { f.calls.push("uncertain"); throw new Error("lost response"); };
    const unknown = { ...input, requestId: "reference-unknown-123" };
    assert.equal((await f.inspector.command(f.api, identity, "s", unknown)).status, "unknown");
    await f.inspector.command(f.api, identity, "s", unknown); assert.equal(f.calls.length, 2);
  } finally { await f.close(); }
});
test("reads validate ownership and keep one immutable per-document paging identity", async () => {
  const f = await fixture();
  try {
    f.store.createProject({id:"other",name:"Other",contributorAgentIds:["agent:test"]});
    for (const [artifactId,projectId] of [["own","work:test"],["outside","other"]])
      f.store.createArtifactMetadata({artifactId,projectId,title:artifactId,visibility:"project_private",actorId:"fixture",createdAt:new Date().toISOString()});
    await assert.rejects(() => f.inspector.read(identity, "s", "artifact", { id: "outside" }), { code: "ARTIFACT_NOT_FOUND" });
    await assert.rejects(() => f.inspector.read(identity, "s", "artifact", { id: "own" }), { code: "INVALID_READ_ID" });
    const args = await f.inspector.read(identity, "s", "artifact", { id: "own", readId: "document-12345", version: 3, contentHash: "abc", offset: 10 });
    assert.equal(args[2].turnExecutionId, "device-inspector:test-device:document-12345");
    assert.equal(args[2].version, 3); assert.equal(args[2].offset, 10);
    await assert.rejects(() => f.inspector.read(identity, "s", "trace", { id: "outside" }), { code: "TURN_NOT_CURRENT" });
    await assert.rejects(() => f.inspector.read(identity, "s", "url", { url: "http://localhost/private" }), { code: "ROUTE_NOT_AVAILABLE" });
  } finally { await f.close(); }
});

test("header read exposes only authorized presentation metadata", async () => {
  const f = await fixture();
  try {
    const task = f.store.createWorkerSession({ projectId: "work:test", title: "Header_task", mainAgentId: "agent:test" });
    f.store.createSession({ id: task.id, projectId: "work:test", workerSessionId: task.id, sessionKind: "worker", agentId: "agent:test", title: "Header",
      provider: "claude-sdk", cwd: "/project/fallback",
      raw: { secret: "private", workspace: { id: "tree:header", repositoryId: "repo:header",
        path: "/project/active", branchName: "feature/ui",
        continuationState: "failed", transitionStrategy: "handoff" } } });
    // Saved workspace details are not authoritative until they match the active binding.
    assert.deepEqual(await f.inspector.read(identity, task.id, "header"), {
      schemaVersion: 1, provider: "claude-sdk", cwd: "/project/fallback",
      branchName: null, continuationState: null, transitionStrategy: null
    });
    const observedAt = "2026-12-15T00:00:00.000Z";
    f.store.upsertGitWorkspaceSnapshot({
      repository: { id: "repo:header", commonGitDirCanonicalPath: "/project/active/.git",
        discoveredAt: observedAt, lastValidatedAt: observedAt },
      inventoryVersion: "fixture:header", observedAt,
      worktrees: [{ worktreeId: "tree:header", path: "/project/active", canonicalPath: "/project/active",
        gitDirCanonicalPath: "/project/active/.git", isMain: true, availability: "available", branchName: "feature/ui" }]
    });
    f.store.createLogicalSessionRoute({ logicalSessionId: task.id, legacySessionId: task.id, sessionKind: "worker", projectId: "work:test",
      providerId: "claude-sdk", providerThreadId: "thread:header", boundCwd: "/project/active",
      worktreeId: "tree:header", repositoryId: "repo:header" });
    assert.deepEqual(await f.inspector.read(identity, task.id, "header"), {
      schemaVersion: 1,
      provider: "claude-sdk", cwd: "/project/active", branchName: "feature/ui",
      continuationState: "failed", transitionStrategy: "handoff"
    });
    await assert.rejects(() => f.inspector.read(identity, "missing", "header"), { code: "SESSION_NOT_FOUND" });
  } finally { await f.close(); }
});

test("memory operations use shared user provenance, version checks and audited rollback", async () => {
  const f = await fixture();
  try {
    const scope = f.inspector.scope("s", identity);
    const memory = await f.inspector.perform(scope, "memory.create", { kind: "fact", content: "Original", tags: "one,two" });
    assert.equal(memory.sourceType, "user"); assert.equal(memory.trustLevel, "trusted");
    const updated = await f.inspector.perform(scope, "memory.update", { id: memory.id, expectedVersion: memory.version, content: "Changed", tags: [] });
    await assert.rejects(() => f.inspector.perform(scope, "memory.update", { id: memory.id, expectedVersion: memory.version, content: "Stale" }), { code: "MEMORY_VERSION_CHANGED" });
    const audit = f.store.listMemoryAudit({ memoryId: memory.id }).find(item => item.action === "update");
    const restored = await f.inspector.perform(scope, "memory.rollback", { id: memory.id, auditId: audit.id, confirmed: true, expectedVersion: updated.version });
    assert.equal(restored.content, "Original"); assert.equal(restored.version, updated.version + 1);
    assert.ok(f.store.listMemoryAudit({ memoryId: memory.id }).some(item => item.action === "rollback"));
    const other = f.store.createMemory({ ownerType: "agent", ownerId: "agent:test", content: "Private", kind: "fact" });
    await assert.rejects(() => f.inspector.read(identity, "s", "memory-audit", { id: other.id }), { code: "MEMORY_NOT_FOUND" });
  } finally { await f.close(); }
});

test("worker inspector binds memory pages and file references to separate logical and physical keys", async () => {
  const sessionId = "session:history";
  const f = await fixture(sessionId);
  try {
    const { project, task, agent } = f.historical;
    const projectId = project.id, workerSessionId = task.id;
    assert.notEqual(workerSessionId, sessionId);
    f.store.createWorkerSession({ id: "session:reserved", projectId, title: "Memory", mainAgentId: agent.agentId });
    const scope = await f.inspector.readScope(workerSessionId, identity);
    assert.equal(scope.sessionId, sessionId);
    assert.equal(scope.workerSessionId, workerSessionId);
    const value = await f.inspector.perform(scope, "memory.create", { kind: "fact", content: "private fact" });
    assert.equal(value.ownerType, "workerSession");
    assert.equal(value.ownerId, workerSessionId);
    assert.equal(value.workerSessionId, workerSessionId);
    assert.equal(value.sourceSessionId, sessionId);
    const page = await f.inspector.read(identity, sessionId, "memories");
    assert.deepEqual(page.items.map(row => row.id), [value.id]);
    const binding = { sessionId, logicalSessionId: workerSessionId, workerSessionId, projectId };
    const database = f.inspector.databaseStore;
    const detail = await database.readDetailMemoryPage(binding, null, 20, {});
    assert.deepEqual(detail.items.map(row => row.resource.id), [value.id]);
    await assert.rejects(database.readClientInspectorMemory({ ...binding, workerSessionId: null }, value.id),
      { code: "DETAIL_SCOPE_CHANGED" });
    await assert.rejects(database.readClientInspectorMemory({ ...binding, logicalSessionId: "session:reserved" }, value.id),
      { code: "DETAIL_SCOPE_CHANGED" });
    await assert.rejects(f.inspector.read(identity, "s", "memory-audit", { id: value.id }), { code: "MEMORY_NOT_FOUND" });
    const files = [];
    f.inspector.references.list = id => { files.push(id); return []; };
    f.inspector.artifacts.listForSession = () => [];
    const snapshot = await f.inspector.snapshot(identity, workerSessionId);
    assert.equal(snapshot.resolvedSessionId, sessionId);
    assert.equal(snapshot.workerSessionId, workerSessionId);
    assert.equal(snapshot.sections.memories.items[0].workerSessionId, workerSessionId);
    await assert.rejects(f.inspector.snapshot(identity, "session:reserved"), { code: "SESSION_NOT_FOUND" });
    await assert.rejects(f.inspector.read(identity, "session:reserved", "artifact",
      { id: "unrelated", referenceId: "pin", readId: "reserved-read" }), { code: "SESSION_NOT_FOUND" });
    assert.deepEqual(files, [sessionId]);
  } finally { await f.close(); }
});
