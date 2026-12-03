import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CollaborationCore } from "../src/collaboration/collaborationCore.mjs";
import { AgentContextService } from "../src/application/agentContextService.mjs";
import { HubService } from "../src/application/hubService.mjs";
import { MemoryExtractor } from "../src/application/memoryExtractor.mjs";
import { MemoryOperationService, reviewExtractedMemory } from "../src/application/memoryOperationService.mjs";
import { MemoryRecallService } from "../src/application/memoryRecallService.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

async function fixture(options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "corptie-memory-tools-"));
  const store = new CorptieStore({
    dbPath: join(directory, "corptie.sqlite"),
    configPath: join(directory, "config.json")
  });
  await store.initialize();
  store.readMemoryTopicSnapshot = sessionId => ({ profile: store.getSessionMemoryTopics(sessionId)?.profile ?? null });
  const core = new CollaborationCore(store);
  const agent = store.createAgent({ name: "Memory Agent", provider: "codex-app-server" });
  const other = store.createAgent({ name: "Other Agent", provider: "claude-sdk" });
  store.createProject({
    id: "work:bound",
    name: "Bound_Work",
    contributorAgentIds: [agent.agentId]
  });
  store.createTask({
    id: "task:bound",
    projectId: "work:bound",
    title: "Bound_Task",
    mainAgentId: agent.agentId
  });
  store.upsertSession({
    id: "session:current",
    title: "Current",
    provider: "codex-app-server",
    status: "running",
    sessionKind: "worker",
    agentId: agent.agentId,
    projectId: "work:bound",
    taskId: "task:bound"
  });
  store.bindSessionToTask("session:current", "task:bound", "work:bound");
  core.bindSession({ agentId: agent.agentId, sessionId: "session:current" });
  const hubService = new HubService({ store });
  const service = new MemoryOperationService({
    store,
    hubService,
    resolveAgentForSession: (sessionId) => core.getAgentForSession(sessionId),
    onDiagnostic: options.onDiagnostic,
    clock: () => "2026-08-18T08:00:00.000Z",
    idFactory: (() => { let value = 0; return () => `fixed-${++value}`; })()
  });
  return { directory, store, core, agent, other, hubService, service };
}

function call(service, actorId, tool, arguments_, metadata = {}) {
  return service.execute({
    actorId,
    tool,
    arguments: arguments_,
    metadata: { sessionId: "session:current", ...metadata }
  });
}

test("manual remember defaults to the most-specific current Task and preserves provenance", async () => {
  const f = await fixture();
  try {
    const remembered = await call(f.service, f.agent.agentId, "corptie_memory_remember", {
      content: "Always summarize changes concisely",
      kind: "preference",
      tags: ["style"]
    });
    assert.equal(remembered.memory.ownerType, "task");
    assert.equal(remembered.memory.ownerId, "task:bound");
    assert.equal(remembered.memory.sourceType, "user");
    assert.equal(remembered.memory.sourceSessionId, "session:current");
    assert.deepEqual(remembered.memory.sourceEventSeqs, [1]);
    const event = f.store.listSessionEvents("session:current")[0];
    assert.equal(event.type, "memory/remember");
    assert.equal(event.payload.memoryId, remembered.memory.id);

    const nextSessionRecall = await f.hubService.retrieveMemory("summarize changes", {
      agentId: f.agent.agentId,
      projectId: "work:bound",
      taskId: "task:bound"
    }, { touch: false });
    assert.equal(nextSessionRecall[0].id, remembered.memory.id);
    const startupContext = await new AgentContextService({
      store: f.store,
      hubService: f.hubService
    }).buildAgentContext(f.agent.agentId, {
      intent: "summarize changes",
      scope: { projectId: "work:bound", taskId: "task:bound" }
    });
    assert.match(startupContext.instructions, /Always summarize changes concisely/);
    const bootstrapIdentity = await new AgentContextService({
      store: f.store, hubService: f.hubService
    }).buildAgentContext(f.agent.agentId, {
      scope: { sessionId: "session:current", projectId: "work:bound", taskId: "task:bound" },
      includeMemories: false
    });
    assert.deepEqual(bootstrapIdentity.memories, []);
    assert.doesNotMatch(bootstrapIdentity.instructions, /Always summarize changes concisely/);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("review confirms a candidate for startup recall and rejects stale or unwanted candidates", async () => {
  const f = await fixture();
  try {
    const candidate = f.store.createMemory({ ownerType: "project", ownerId: "work:bound", kind: "fact",
      content: "Original candidate", sourceType: "extracted", sourceSessionId: "session:current",
      promotionStatus: "candidate", trustLevel: "untrusted" });
    const scope = { projectId: "work:bound", agentId: f.agent.agentId, sessionId: "session:current" };
    const recall = new MemoryRecallService({ store: f.store, hubService: new HubService({ store: f.store }) });
    assert.equal((await recall.startup(scope)).memories.length, 0);
    const confirmed = reviewExtractedMemory(f.store, candidate.id, {
      action: "confirm", content: "Verified durable fact", expectedVersion: 1, actorId: "user:test"
    });
    assert.equal(confirmed.promotion_status, "active");
    assert.equal(confirmed.trust_level, "trusted");
    assert.equal(confirmed.confidence, 1);
    assert.equal((await recall.startup(scope, { intent: "Verified durable fact" })).memories[0].id, candidate.id);
    const startupContext = await new AgentContextService({
      store: f.store, hubService: f.hubService, recallService: recall
    }).buildAgentContext(f.agent.agentId, { scope, intent: "Verified durable fact" });
    assert.match(startupContext.instructions, /Verified durable fact/);
    const startupAudit = f.store.listMemoryRecallAudit({ sessionId: scope.sessionId })
      .find((entry) => entry.id === startupContext.recall.id);
    assert.deepEqual(startupAudit.selectedIds, [candidate.id]);
    assert.equal(startupAudit.diagnostics.injection.status, "context_included");
    assert.throws(() => reviewExtractedMemory(f.store, candidate.id, {
      action: "confirm", expectedVersion: 1, actorId: "user:test"
    }), { code: "MEMORY_REVIEW_CONFLICT" });
    const unwanted = f.store.createMemory({ ownerType: "project", ownerId: "work:bound", kind: "fact",
      content: "Unwanted", sourceType: "extracted", sourceSessionId: "session:current",
      promotionStatus: "candidate", trustLevel: "untrusted" });
    assert.equal(reviewExtractedMemory(f.store, unwanted.id, {
      action: "reject", expectedVersion: 1, actorId: "user:test"
    }).promotion_status, "archived");
    assert.ok(!(await recall.startup(scope)).memories.some((item) => item.id === unwanted.id));
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("remember derives Project/Task owners and rejects every unbound scope", async () => {
  const f = await fixture();
  try {
    const project = await call(f.service, f.agent.agentId, "corptie_memory_remember", {
      content: "Bound work decision",
      kind: "fact",
      scope: "project"
    });
    assert.equal(project.memory.ownerId, "work:bound");
    const task = await call(f.service, f.agent.agentId, "corptie_memory_remember", {
      content: "Bound work item lesson",
      kind: "lesson",
      scope: "task"
    });
    assert.equal(task.memory.ownerId, "task:bound");

    f.store.upsertSession({
      id: "session:assistant",
      title: "Assistant",
      provider: "claude-sdk",
      status: "running",
      sessionKind: "assistantChat",
      agentId: f.other.agentId
    });
    f.core.bindSession({ agentId: f.other.agentId, sessionId: "session:assistant" });
    await assert.rejects(
      () => f.service.execute({
        actorId: f.other.agentId,
        tool: "corptie_memory_remember",
        arguments: { content: "escape", kind: "fact", scope: "project" },
        metadata: { sessionId: "session:assistant" }
      }),
      { code: "MEMORY_SCOPE_FORBIDDEN" }
    );
    const assistantMemory = await f.service.execute({
      actorId: f.other.agentId,
      tool: "corptie_memory_remember",
      arguments: { content: "Agent-only memory", kind: "fact", scope: "agent" },
      metadata: { sessionId: "session:assistant" }
    });
    assert.equal(assistantMemory.memory.ownerType, "agent");
    assert.equal(assistantMemory.memory.ownerId, f.other.agentId);
    await assert.rejects(
      () => call(f.service, f.other.agentId, "corptie_memory_remember", { content: "escape", kind: "fact" }),
      { code: "MEMORY_SESSION_SCOPE_REQUIRED" }
    );
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("five Project Chat Sessions sharing one Agent route independently and deduplicate retries per Session", async () => {
  const f = await fixture();
  try {
    const sessions = [];
    for (let index = 1; index <= 5; index += 1) {
      const projectId = `work:batch-${index}`;
      const sessionId = `session:batch-${index}`;
      f.store.createProject({
        id: projectId,
        name: `Batch_Work_${index}`,
        contributorAgentIds: [f.agent.agentId]
      });
      f.store.upsertSession({
        id: sessionId,
        title: `Batch Session ${index}`,
        provider: "codex-app-server",
        status: "running",
        sessionKind: "projectChat",
        agentId: f.agent.agentId,
        projectId
      });
      f.core.bindSession({ agentId: f.agent.agentId, sessionId });
      sessions.push({ projectId, sessionId });
    }
    assert.equal(f.store.getAgent(f.agent.agentId).currentSessionId, "session:batch-5");

    const firstPass = await Promise.all(sessions.map(({ projectId, sessionId }) => f.service.execute({
      actorId: f.agent.agentId,
      tool: "corptie_memory_remember",
      arguments: {
        content: "Identical durable instruction",
        kind: "procedure",
        scope: "project",
        idempotency_key: "same-instruction"
      },
      metadata: { sessionId, projectId }
    })));
    assert.deepEqual(firstPass.map((result) => result.memory.ownerId), sessions.map((item) => item.projectId));
    assert.ok(firstPass.every((result) => result.idempotentReplay === false));

    const retries = await Promise.all(sessions.map(({ projectId, sessionId }) => f.service.execute({
      actorId: f.agent.agentId,
      tool: "corptie_memory_remember",
      arguments: {
        content: "Identical durable instruction",
        kind: "procedure",
        scope: "project",
        idempotency_key: "same-instruction"
      },
      metadata: { sessionId, projectId }
    })));
    assert.deepEqual(retries.map((result) => result.memory.id), firstPass.map((result) => result.memory.id));
    assert.ok(retries.every((result) => result.idempotentReplay === true));

    for (const { projectId, sessionId } of sessions) {
      const memories = f.store.listMemoriesByOwner("project", projectId);
      assert.equal(memories.length, 1);
      assert.equal(memories[0].source_session_id, sessionId);
      const rememberEvents = f.store.listSessionEvents(sessionId)
        .filter((event) => event.type === "memory/remember");
      assert.equal(rememberEvents.length, 1);
      assert.equal(Object.hasOwn(rememberEvents[0].payload, "content"), false);
    }
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("remember rejects cross-Project claims and idempotency conflicts with content-free diagnostics", async () => {
  const diagnostics = [];
  const f = await fixture({ onDiagnostic: (entry) => diagnostics.push(entry) });
  try {
    const created = await call(f.service, f.agent.agentId, "corptie_memory_remember", {
      content: "Sensitive durable正文",
      kind: "fact",
      scope: "project",
      idempotency_key: "stable-request"
    }, { projectId: "work:bound" });

    await assert.rejects(
      () => call(f.service, f.agent.agentId, "corptie_memory_remember", {
        content: "Different sensitive正文",
        kind: "fact",
        scope: "project",
        idempotency_key: "stable-request"
      }, { projectId: "work:bound" }),
      (error) => error.code === "MEMORY_IDEMPOTENCY_CONFLICT"
        && error.stage === "idempotency_resolution"
        && error.message.includes("sessionId=session:current")
        && error.message.includes("projectId=work:bound")
    );
    await assert.rejects(
      () => call(f.service, f.agent.agentId, "corptie_memory_remember", {
        content: "Sensitive cross-work正文",
        kind: "fact",
        scope: "project"
      }, { projectId: "work:other" }),
      (error) => error.code === "MEMORY_SESSION_SCOPE_REQUIRED"
        && error.stage === "context_resolution"
        && error.message.includes("sessionId=session:current")
        && error.message.includes("projectId=work:bound")
    );

    assert.equal(f.store.listMemoriesByOwner("project", "work:bound").length, 1);
    assert.equal(f.store.getMemory(created.memory.id).source_session_id, "session:current");
    assert.deepEqual(diagnostics.map(({ sessionId, targetProjectId, failureStage, errorCode }) => ({
      sessionId, targetProjectId, failureStage, errorCode
    })), [{
      sessionId: "session:current",
      targetProjectId: "work:bound",
      failureStage: "idempotency_resolution",
      errorCode: "MEMORY_IDEMPOTENCY_CONFLICT"
    }, {
      sessionId: "session:current",
      targetProjectId: "work:bound",
      failureStage: "context_resolution",
      errorCode: "MEMORY_SESSION_SCOPE_REQUIRED"
    }]);
    const failureEvents = f.store.listSessionEvents("session:current")
      .filter((event) => event.type === "memory/remember-failed");
    assert.equal(failureEvents.length, 2);
    const serializedDiagnostics = JSON.stringify({ diagnostics, failureEvents });
    assert.doesNotMatch(serializedDiagnostics, /Sensitive durable正文|Different sensitive正文|Sensitive cross-work正文/);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("update/revoke preserve ownership and source; revoke remains auditable but stops search and injection", async () => {
  const f = await fixture();
  try {
    const created = await call(f.service, f.agent.agentId, "corptie_memory_remember", {
      content: "Use the old convention",
      kind: "preference",
      scope: "agent"
    });
    const updated = await call(f.service, f.agent.agentId, "corptie_memory_update", {
      memory_id: created.memory.id,
      content: "Use the corrected convention"
    });
    assert.equal(updated.memory.content, "Use the corrected convention");
    assert.equal(updated.memory.sourceSessionId, "session:current");
    assert.deepEqual(updated.memory.sourceEventSeqs, [1]);

    const revoked = await call(f.service, f.agent.agentId, "corptie_memory_revoke", {
      memory_id: created.memory.id,
      reason: "User withdrew the preference"
    });
    assert.equal(revoked.memory.revokedAt, "2026-08-18T08:00:00.000Z");
    assert.equal(f.store.getMemory(created.memory.id).source_session_id, "session:current");
    assert.deepEqual(await f.hubService.retrieveMemory("corrected convention", {
      agentId: f.agent.agentId
    }), []);
    assert.deepEqual(await f.hubService.retrieveMemory("", { agentId: f.agent.agentId }), []);

    const activeList = await call(f.service, f.agent.agentId, "corptie_memory_list", {});
    assert.equal(activeList.count, 0);
    const auditList = await call(f.service, f.agent.agentId, "corptie_memory_list", { include_revoked: true });
    assert.equal(auditList.count, 1);
    assert.equal(auditList.memories[0].structured.revocation.reason, "User withdrew the preference");
    assert.equal(auditList.memories[0].sourceSessionId, "session:current");
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("explicit search returns relevant memories and empty intent returns none", async () => {
  const f = await fixture();
  try {
    const first = f.store.createMemory({
      ownerType: "agent", ownerId: f.agent.agentId, kind: "fact", content: "Alpha convention", confidence: 0.9
    });
    const second = f.store.createMemory({
      ownerType: "agent", ownerId: f.agent.agentId, kind: "fact", content: "Beta convention", confidence: 0.8
    });
    const search = await call(f.service, f.agent.agentId, "corptie_memory_search", { intent: "Alpha" });
    assert.equal(search.memories[0].usageCount, 1);
    assert.ok(search.memories[0].lastAccessedAt);
    assert.equal(f.store.getMemory(second.id).usage_count, 0);

    const startup = await call(f.service, f.agent.agentId, "corptie_memory_search", { intent: "" });
    assert.equal(startup.count, 0);
    assert.equal(f.store.getMemory(first.id).usage_count, 1);
    assert.equal(f.store.getMemory(second.id).usage_count, 0);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("legacy MCP search alias and Host Tool search share one operation result contract", async () => {
  const f = await fixture();
  try {
    const memory = f.store.createMemory({
      ownerType: "agent", ownerId: f.agent.agentId, kind: "procedure", content: "Release checklist"
    });
    const host = await call(f.service, f.agent.agentId, "corptie_memory_search", { intent: "Release" });
    const legacy = await call(f.service, f.agent.agentId, "corptie.memory.search", { intent: "Release" });
    assert.deepEqual(host.scopes, legacy.scopes);
    assert.deepEqual(host.memories.map((item) => item.id), [memory.id]);
    assert.deepEqual(legacy.memories.map((item) => item.id), [memory.id]);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("automatic extraction and manual memory use distinct source_type with exact event provenance", async () => {
  const f = await fixture();
  try {
    f.store.upsertTimelineItemProjection("session:current", { id: "event:extract-source", type: "userMessage", text: "Stable extracted fact" });
    f.store.appendSessionEvent({
      eventId: "event:extract-source",
      sessionId: "session:current",
      type: "SessionUserMessageCreated",
      source: { type: "desktop" }, producer: "user", payload: { message: { id: "event:extract-source", text: "Stable extracted fact" } }
    });
    const extracted = await new MemoryExtractor({ store: f.store, classifyMany: async (events) => [{
      retention: { basis: "stable_knowledge", evidenceIndex: 0 },
      eventSequence: events[0].sequence, evidence: events[0].text, content: events[0].text,
      kind: "fact", scope: "task", scopeRationale: "Task context", rationale: "Stable fact",
      confidence: 0.8, conflict: false, primaryTopic: "work_project"
    }] }).extractFromSession("session:current", {
      agentId: f.agent.agentId,
      projectId: "work:bound",
      taskId: "task:bound"
    });
    assert.equal(extracted[0].source_type, "extracted");
    assert.equal(extracted[0].source_session_id, "session:current");
    assert.deepEqual(JSON.parse(extracted[0].source_event_seqs_json), [1]);

    const manual = await call(f.service, f.agent.agentId, "corptie_memory_remember", {
      content: "Manual preference",
      kind: "preference"
    });
    assert.equal(manual.memory.sourceType, "user");
    assert.equal(manual.memory.sourceSessionId, "session:current");
    assert.deepEqual(manual.memory.sourceEventSeqs, [2]);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("remember and update validate explicit preference dimensions against the saved clause", async () => {
  const f = await fixture();
  try {
    const args = { content:"iOS 消息列表保留摘要", kind:"preference", scope:"project",
      applies_to:["all"], delivery_mode:"applicable_preference", preference_scope:{platform:["iOS"], module:["消息列表"]} };
    const saved = await call(f.service, f.agent.agentId, "corptie_memory_remember", args);
    const recall = new MemoryRecallService({store:f.store, hubService:f.hubService});
    const select = text => recall.applicablePreferences({projectId:"work:bound"}, {}, text)?.selectedIds ?? [];
    assert.deepEqual(select("iOS 消息列表"), [saved.memory.id]);
    assert.deepEqual(select("macOS 消息列表"), []);
    await assert.rejects(async () => call(f.service, f.agent.agentId, "corptie_memory_update", {
      memory_id:saved.memory.id, preference_scope:{platform:["android"]}
    }), /scope evidence/);
    await call(f.service, f.agent.agentId, "corptie_memory_update", { memory_id:saved.memory.id,
      content:"macOS 消息列表保留摘要", preference_scope:{platform:["macOS"],module:["消息列表"]} });
    assert.deepEqual(select("iOS 消息列表"), []);
    assert.deepEqual(select("macOS 消息列表"), [saved.memory.id]);
  } finally { await f.store.close(); await rm(f.directory,{recursive:true,force:true}); }
});
