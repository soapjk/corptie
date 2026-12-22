import { resolveMemorySourceSession } from "../src/application/memorySourceSession.mjs";
import { prepareLegacySchemaFixture } from "./helpers/legacySchemaFixture.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HubService } from "../src/application/hubService.mjs";
import { MemoryExtractor } from "../src/application/memoryExtractor.mjs";
import { MemoryLifecycleService } from "../src/application/memoryLifecycleService.mjs";
import { MemoryRecallService, lightweightTrigger, presentMemoryRecallAudit, presentSessionMemoryHits } from "../src/application/memoryRecallService.mjs";
import { memoryDynamicTools } from "../src/application/memoryDynamicTools.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { createSessionApplicationComposition } from "../src/application/sessionApplicationComposition.mjs";
import { AgentProviderRegistry } from "../src/agent-provider/agentProviderRegistry.mjs";
import { CallbackAgentProvider } from "../src/agent-provider/callbackAgentProvider.mjs";
import { AGENT_PROVIDER_CAPABILITIES } from "../src/agent-provider/contracts.mjs";
import { AgentContextService } from "../src/application/agentContextService.mjs";
import { createCollaborationProviderOptions } from "../src/adapters/collaborationProviderOptions.mjs";
import { AsyncHubService } from "../src/application/asyncHubService.mjs";
import { AsyncMemoryRecallService } from "../src/application/asyncMemoryRecallService.mjs";
import { AsyncMemoryTopicService } from "../src/application/asyncMemoryTopicService.mjs";
import { reviewExtractedMemory } from "../src/application/memoryOperationService.mjs";
import { memoryMessageProfile } from "../src/application/memoryMessageProfile.mjs";
import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-memory-recall-"));
  const dbPath = join(directory, "corptie.sqlite");
  const configPath = join(directory, "config.json");
  const store = new CorptieStore({ dbPath, configPath });
  await store.initialize();
  const agent = store.createAgent({ id: "agent:recall", name: "Recall" });
  store.createProject({ id: "work:recall", name: "Recall", contributorAgentIds: [agent.agentId] });
  store.createWorkerSession({ id: "session:worker-recall", projectId: "work:recall", title: "Recall", mainAgentId: agent.agentId });
  store.createSession({
    id: "session:recall", title: "Recall", provider: "codex-app-server", status: "running",
    sessionKind: "worker", agentId: agent.agentId,
    projectId: "work:recall", workerSessionId: "session:worker-recall"
  });
  return {
    directory, dbPath, configPath, store,
    scope: {
      sessionId: "session:recall", agentId: agent.agentId,
      projectId: "work:recall", workerSessionId: "session:worker-recall"
    }
  };
}

function memory(store, input) {
  return store.createMemory({
    ownerType: "agent", ownerId: "agent:recall", kind: "fact",
    content: input.content, confidence: input.confidence ?? 0.9,
    sourceType: input.sourceType ?? "user", trustLevel: input.trustLevel ?? "trusted",
    promotionStatus: input.promotionStatus ?? "active", expiresAt: input.expiresAt,
    ...input
  });
}

test("startup needs an intent and ranks relevant trusted memories by scope", async () => {
  const f = await fixture();
  try {
    memory(f.store, { ownerType: "agent", ownerId: "agent:recall", content: "same agent" });
    memory(f.store, { ownerType: "project", ownerId: "work:recall", content: "same project" });
    memory(f.store, {
      ownerType: "workerSession", ownerId: "session:worker-recall", workerSessionId: "session:worker-recall",
      sourceSessionId: "session:recall", content: "same work item"
    });
    memory(f.store, { content: "untrusted", sourceType: "extracted", trustLevel: "untrusted" });
    memory(f.store, { content: "low confidence", confidence: 0.69 });
    memory(f.store, { content: "expired", expiresAt: "2020-01-01T00:00:00.000Z" });
    for (let index = 0; index < 10; index += 1) memory(f.store, { content: `bounded ${index}` });

    const recall = await new MemoryRecallService({
      store: f.store, hubService: new HubService({ store: f.store }),
      clock: () => "2026-08-23T00:00:00.000Z"
    }).startup(f.scope, { intent: "same" });
    assert.equal(recall.memories.length, 3);
    assert.deepEqual(recall.memories.slice(0, 3).map((item) => item.owner_type), ["workerSession", "project", "agent"]);
    assert.ok(recall.memories.every((item) => item.trust_level === "trusted"));
    assert.equal(recall.mode, "bounded_trusted");
    const presented = presentMemoryRecallAudit(f.store, recall);
    assert.equal(presented.candidateEntries.length, recall.candidateIds.length);
    assert.equal(presented.candidateEntries[0].content, "same work item");
    assert.equal(presented.candidateEntries[0].snapshotAtRecall, true);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("per-turn trigger is model-free, diagnostic, and Deep Recall degrades explicitly", async () => {
  const f = await fixture();
  try {
    memory(f.store, { content: "Use provider-neutral Memory tools for every Provider" });
    let embeddingCalls = 0;
    const hub = new HubService({ store: f.store, embedder: async () => { embeddingCalls += 1; return [1, 0]; } });
    const recall = new MemoryRecallService({ store: f.store, hubService: hub });
    const skipped = await recall.turn("", f.scope);
    assert.equal(skipped.mode, "skipped");
    assert.equal(embeddingCalls, 0);
    const light = await recall.turn("How should I implement Memory tools again?", f.scope);
    assert.equal(light.mode, "lightweight");
    assert.equal(embeddingCalls, 0);
    const deep = await recall.explicitSearch("Memory Provider", f.scope, { deepRecall: true });
    assert.equal(deep.mode, "deep");
    assert.ok(embeddingCalls > 0);

    const degraded = await new MemoryRecallService({
      store: f.store, hubService: new HubService({ store: f.store })
    }).explicitSearch("Memory Provider", f.scope, { deepRecall: true });
    assert.equal(degraded.reason, "deep_recall_unavailable_fell_back_to_lexical");
    assert.equal(degraded.diagnostics.degraded, true);
    assert.equal(lightweightTrigger("hi").triggered, false);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("Session Memory hits deduplicate accepted Turns and keep older distinct hits", async () => {
  const f = await fixture();
  try {
    const repeated = memory(f.store, { content: "Shared preference" });
    const older = memory(f.store, { content: "Older distinct preference" });
    const candidate = memory(f.store, { content: "Only a candidate" });
    const record = (selected, status) => {
      const audit = f.store.createMemoryRecallAudit({
        sessionId: f.scope.sessionId, phase: "turn", mode: "lightweight",
        reason: "test", candidateIds: [candidate.id], selectedIds: selected.map((item) => item.id),
        diagnostics: { selectedEntries: selected.map((item) => ({
          id: item.id, kind: item.kind, content: item.content,
          ownerType: item.owner_type, ownerId: item.owner_id, snapshotAtRecall: true
        })) }
      });
      f.store.updateMemoryRecallAuditInjection(audit.id, status);
    };
    record([older], "provider_accepted");
    for (let index = 0; index < 12; index += 1) record([repeated], "provider_accepted");
    record([candidate], "budget_omitted");
    record([candidate], "provider_rejected");
    const hits = presentSessionMemoryHits(f.store, f.scope.sessionId);
    assert.deepEqual(new Set(hits.map((item) => item.id)), new Set([repeated.id, older.id]));
    assert.equal(hits.length, 2);
    assert.equal(hits.find((item) => item.id === older.id)?.content, "Older distinct preference");
    assert.ok(hits.every((item) => item.snapshotAtRecall));
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("development discussion excludes a personal fact until the conversation turns to pets", async () => {
  const f = await fixture();
  try {
    const cat = memory(f.store, { ownerType: "global", ownerId: "user:local",
      content: "用户养有一只公猫。", primaryTopic: "personal", confidence: 0.99 });
    const rule = memory(f.store, { ownerType: "global", ownerId: "user:local",
      kind: "preference", content: "开发任务完成后集中测试。", primaryTopic: "programming",
      appliesTo: ["development"], deliveryMode: "applicable_preference", confidence: 0.99 });
    const service = new MemoryRecallService({ store: f.store, hubService: new HubService({ store: f.store }) });
    const profile = { topics: ["programming"], contexts: ["development"] };
    assert.deepEqual(service.applicablePreferences(f.scope, profile).selectedIds, [rule.id]);
    const exception = memory(f.store, { ownerType: "project", ownerId: f.scope.projectId, kind: "preference",
      content: "本项目分模块测试。", appliesTo: ["development"], deliveryMode: "applicable_preference" });
    assert.deepEqual(service.applicablePreferences(f.scope, profile).selectedIds, [rule.id, exception.id]);
    assert.deepEqual(service.applicablePreferences({ ...f.scope, projectId: null, workerSessionId: null }, profile).selectedIds, [rule.id]);
    const sdk = await service.startup(f.scope, { intent: "讨论 MarketCow SDK", profile });
    assert.ok(!sdk.selectedIds.includes(cat.id));
    const pet = await service.turn("我养的公猫怎么样", f.scope,
      { profile: { topics: ["personal"], contexts: ["personal"] } });
    assert.ok(pet.selectedIds.includes(cat.id));
    const back = await service.turn("继续讨论 MarketCow SDK", f.scope, { profile });
    assert.ok(!back.selectedIds.includes(cat.id));
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("long technical messages do not recall personal facts from common Chinese fragments", async () => {
  const f = await fixture();
  try {
    const cat = memory(f.store, { ownerType: "global", ownerId: "user:local",
      content: "用户养有一只公猫。", confidence: 0.99 });
    const dumbbells = memory(f.store, { ownerType: "global", ownerId: "user:local",
      content: "用户现有一对约5公斤的哑铃。", confidence: 0.99 });
    const recall = new MemoryRecallService({ store: f.store, hubService: new HubService({ store: f.store }) });
    const technicalMessage = "用户反馈 MarketCow SDK 的 WebSocket 连接有一个 503 错误。"
      + "先核对服务端日志和握手响应，再比较请求时间、连接数及授权信息。"
      + "当前测试环境中有一条连接正常，但第二条连接失败；日志包含轮换、窗口和重试事件。"
      + "请只读检查客户端的状态和服务端并发限制，记录每个阶段的观察结果。"
      + "不能从单次失败判断云服务器的真实容量，也不能把上游轮换算作下游重连。";
    const result = await recall.turn(technicalMessage, f.scope);
    assert.ok(!result.selectedIds.includes(cat.id));
    assert.ok(!result.selectedIds.includes(dumbbells.id));
    assert.ok((await recall.turn("我养的公猫最近怎么样", f.scope)).selectedIds.includes(cat.id));
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("low-confidence trusted Memory starts up and Chinese paraphrases recall without a cue", async () => {
  const f = await fixture();
  try {
    const retained = memory(f.store, { content: "提交代码之前先运行本地测试", confidence: 0.5 });
    const service = new MemoryRecallService({ store: f.store, hubService: new HubService({ store: f.store }) });
    assert.equal((await service.startup(f.scope, { intent: "代码提交前需要运行测试吗" })).memories[0].id, retained.id);
    const recall = await service.turn("代码提交前需要运行测试吗", f.scope);
    assert.deepEqual(recall.selectedIds, [retained.id]);
    service.markInjection(recall, "context_included");
    const [audit] = f.store.listMemoryRecallAudit({ sessionId: f.scope.sessionId });
    assert.equal(presentMemoryRecallAudit(f.store, audit).injectionStatus, "context_included");
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("startup is complete only after Provider acceptance or an empty selection", async () => {
  const f = await fixture();
  try {
    const service = new MemoryRecallService({ store: f.store, hubService: new HubService({ store: f.store }) });
    const empty = await service.startup(f.scope);
    assert.equal(service.hasStartupRecall(f.scope.sessionId), false);
    service.markInjection(empty, "not_selected");
    assert.equal(service.hasStartupRecall(f.scope.sessionId), true);

    const sessionId = "session:startup-status";
    f.store.createSession({ id: sessionId, title: "Status", provider: "test-provider",
      status: "running", sessionKind: "assistantChat", agentId: f.scope.agentId });
    memory(f.store, { content: "Preferred durable rule" });
    const selected = await service.startup({ sessionId, agentId: f.scope.agentId }, { intent: "Preferred durable rule" });
    service.markInjection(selected, "context_included");
    assert.equal(service.hasStartupRecall(sessionId), false);
    service.markInjection(selected, "provider_rejected");
    assert.equal(service.hasStartupRecall(sessionId), false);
    service.markInjection(selected, "provider_accepted");
    assert.equal(service.hasStartupRecall(sessionId), true);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("recall audit keeps the selected memory content at recall time and labels legacy fallback", async () => {
  const f = await fixture();
  try {
    const selected = memory(f.store, { content: "Remember the original workflow" });
    await new MemoryRecallService({ store: f.store, hubService: new HubService({ store: f.store }) })
      .explicitSearch("original workflow", f.scope);
    f.store.updateMemory(selected.id, { content: "Updated workflow" });
    const [audit] = f.store.listMemoryRecallAudit({ sessionId: f.scope.sessionId });
    assert.deepEqual(f.store.listMemoryRecallAudit({ memoryId: selected.id }).map((entry) => entry.id), [audit.id]);
    const presented = presentMemoryRecallAudit(f.store, audit);
    assert.deepEqual(presented.selectedEntries.map((entry) => [entry.content, entry.snapshotAtRecall]), [
      ["Remember the original workflow", true]
    ]);

    const legacy = f.store.createMemoryRecallAudit({
      sessionId: f.scope.sessionId, phase: "turn", mode: "lightweight", reason: "legacy",
      selectedIds: [selected.id], candidateIds: [selected.id]
    });
    assert.deepEqual(presentMemoryRecallAudit(f.store, legacy).selectedEntries.map((entry) => [entry.content, entry.snapshotAtRecall]), [
      ["Updated workflow", false]
    ]);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("grounded preferences activate while injected recall stays excluded", async () => {
  const f = await fixture();
  try {
    f.store.appendSessionEvent({
      eventId: "event:memory-inject", sessionId: "session:recall", type: "memory/inject",
      producer: "memory", source: { type: "memory-recall" }, payload: { text: "do not relearn" }
    });
    f.store.upsertTimelineItemProjection("session:recall", { id: "event:user-preference", type: "userMessage", text: "以后先运行本地测试" });
    f.store.appendSessionEvent({
      eventId: "event:user-preference", sessionId: "session:recall", type: "SessionUserMessageCreated",
      source: { type: "desktop" }, producer: "user", payload: { message: { id: "event:user-preference", text: "以后先运行本地测试" } }
    });
    const extracted = await new MemoryExtractor({ store: f.store, classifyMany: async (events) => [{
      retention: { basis: "personal_preference", evidenceIndex: 0 },
      eventSequence: events[0].sequence, evidence: events[0].text, content: events[0].text,
      kind: "preference", scope: "workerSession", scopeRationale: "Task-specific",
      rationale: "User preference", confidence: 0.8, conflict: false, primaryTopic: "programming"
    }] }).extractFromSession("session:recall");
    assert.equal(extracted.length, 1);
    assert.equal(extracted[0].content, "以后先运行本地测试");
    assert.equal(extracted[0].promotion_status, "active");
    assert.equal(extracted[0].trust_level, "trusted");
    assert.equal(extracted[0].auto_applied, 1);
    const recall = await new MemoryRecallService({ store: f.store, hubService: new HubService({ store: f.store }) })
      .startup(f.scope);
    assert.equal(recall.memories.length, 0);
    const audit = f.store.listMemoryRecallAudit({ sessionId: f.scope.sessionId })
      .find((entry) => entry.id === recall.id);
    assert.equal(presentMemoryRecallAudit(f.store, audit).pendingReviewCount, 0);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

function createRecallProjectChat(f, sessionId, projectId) {
  f.store.createSession({ id: sessionId, title: sessionId, provider: "test-provider",
    status: "running", sessionKind: "projectChat", projectId, agentId: f.scope.agentId });
  f.store.createLogicalSessionRoute({ logicalSessionId: `logical:${sessionId}`, legacySessionId: sessionId,
    providerId: "test-provider", providerThreadId: sessionId, providerSessionId: sessionId,
    sessionName: sessionId, boundCwd: f.directory });
}

function recallDispatchPorts(seed) {
  const store = projectWorkspaceTestStore(seed);
  const hubService = new AsyncHubService({ store });
  const recallService = new AsyncMemoryRecallService({ store, hubService });
  const sessionBindingRepository = {
    async resolve(id) {
      const { sessionId, requestedSessionId, logical, session } = await store.getSessionReferenceData(id);
      const { bindingId, providerId, providerSessionId, providerMetadata } = logical.activeBinding;
      return { sessionId, requestedSessionId, logicalSessionId: logical.logicalSessionId,
        bindingId, providerId, providerSessionId, routingVersion: logical.routingVersion,
        metadata: { session, providerMetadata, legacySessionId: sessionId } };
    }
  };
  return { store, hubService, recallService, sessionBindingRepository };
}

// Standalone audit writes intentionally run outside the Provider latency path.
// Wait for settlement before draining the projection worker in these tests.
async function sendWithAudit(service, sessionId, message) {
  const audit = service.standaloneMemoryAudit;
  const settled = Promise.withResolvers();
  service.standaloneMemoryAudit = {
    stage: (...args) => audit.stage(...args).catch(error => {
      settled.reject(error);
      throw error;
    }),
    settle: (...args) => audit.settle(...args).then(settled.resolve, settled.reject)
  };
  try {
    await Promise.all([service.sendMessage(sessionId, message), settled.promise]);
  } finally {
    service.standaloneMemoryAudit = audit;
  }
}

async function drainDispatchAudits(store) {
  // Standalone sends return before staging and settlement finish. An empty
  // snapshot while either write is in flight does not mean the drain is done.
  for (let count = 0; count < 1000; count++) {
    const idle = store.writerIdle;
    if (await store.query("hasDispatchAuditWork", [], { fresh: true })) await store.projectDispatchAudit();
    else if (idle && store.writerIdle) return;
  }
  assert.fail("audit worker made no progress");
}

test("prepared Chat dispatch supplies relevant facts on the first personal question and projects accepted hits", async () => {
  const f = await fixture();
  let topics;
  try {
    const id = "session:personal";
    f.store.createSession({ id, title: id, provider: "test-provider",
      status: "complete", sessionKind: "assistantChat", agentId: f.scope.agentId });
    f.store.createLogicalSessionRoute({ logicalSessionId: "logical:personal", legacySessionId: id,
      providerId: "test-provider", providerThreadId: id, providerSessionId: id, sessionName: id, boundCwd: f.directory });
    const save = (content, fields = {}) => memory(f.store, { ownerType: "global", ownerId: "user:local",
      primaryTopic: "fitness_health", content, ...fields });
    const active = save("运动目标是维持体型。", { appliesTo: ["fitness"] });
    const roleFact = save("固定周六参加长跑。", { ownerType: "agent", ownerId: f.scope.agentId,
      primaryTopic: null, appliesTo: ["fitness"] });
    const preference = save("建议分两餐安排。", {
      kind: "preference", appliesTo: ["fitness"], deliveryMode: "applicable_preference" });
    const pending = save("体重记录需复核。", { primaryTopic: "personal", secondaryTopics: ["fitness_health"],
      appliesTo: ["personal", "fitness"], promotionStatus: "candidate", trustLevel: "untrusted", sourceType: "extracted" });
    const restricted = [pending, save("已撤回。", { revokedAt: new Date().toISOString() }),
      save("未受信。", { trustLevel: "untrusted" }), save("已过期。", { expiresAt: "2020-01-01T00:00:00Z" }),
      save("项目专用。", { ownerType: "project", ownerId: f.scope.projectId }),
      save("只限投资。", { appliesTo: ["finance"] }), save("养有一只宠物。", { primaryTopic: "personal" }),
      save("按需规则。", { kind: "preference" })];
    const { store, recallService, sessionBindingRepository } = recallDispatchPorts(f.store);
    topics = new AsyncMemoryTopicService({ store });
    const reference = await sessionBindingRepository.resolve(id);
    const service = createSessionApplicationComposition({
      store, sessionBindingRepository, agentProviderRegistry: {}, memoryRecallService: recallService,
      memoryTopicService: topics, resolveContextReferences: async () => null, mcpAssignmentRevisionForAgent: () => null
    });
    const prepare = () => service.resolveMessageContext(reference, { preparingOrdinary: true });
    const assemble = await prepare();
    const records = [];
    const request = { message: "我一天吃多少合适？", source: { type: "remote-client" } };
    const first = await assemble({ ...request, dispatchAuditRecords: records });
    for (const entry of [active, roleFact, preference]) assert.ok(first.prompt.includes(entry.content));
    for (const entry of restricted) assert.ok(!first.prompt.includes(entry.content));
    assert.equal(first.memoryRecall.phase, "startup");
    assert.deepEqual(new Set(records.find(r => r.phase === "startup").diagnostics.topicFactIds),
      new Set([active.id, roleFact.id]));
    await store.stageStandaloneMemoryAudit(id, records);
    await drainDispatchAudits(store);
    assert.equal(f.store.listSessionMemoryHits(id).length, 0);
    await store.settleStandaloneMemoryAudit(id, records.map(record => record.id), "provider_accepted");
    await drainDispatchAudits(store);
    assert.deepEqual(new Set(f.store.listSessionMemoryHits(id).map(hit => hit.memoryId)),
      new Set([active.id, roleFact.id, preference.id]));
    assert.equal(f.store.getMemory(active.id).usage_count, 1);
    assert.equal(f.store.getMemory(pending.id).usage_count, 0);

    // Classification can finish after the published assembly was prepared.
    topics.rememberProfile(id, { topics: ["fitness_health"], contexts: ["fitness"], keywords: [] });
    const followup = await assemble({ ...request, message: "继续", dispatchAuditRecords: [] });
    assert.ok(followup.prompt.includes(preference.content));
    const personal = await assemble({ ...request, message: "那我呢？", dispatchAuditRecords: [] });
    assert.ok(personal.prompt.includes(active.content));
    const switched = await assemble({ ...request, message: "帮我调试后端代码", dispatchAuditRecords: [] });
    for (const entry of [active, roleFact, preference]) assert.ok(!switched.prompt.includes(entry.content));
    const channel = await assemble({ ...request, source: { type: "session_channel" }, dispatchAuditRecords: [] });
    assert.ok(!channel.prompt.includes(active.content));

    reviewExtractedMemory(f.store, pending.id, { action: "confirm", expectedVersion: pending.version, actorId: "user:test" });
    const confirmed = await (await prepare())({ ...request, dispatchAuditRecords: [] });
    assert.equal(confirmed.memoryRecall.phase, "turn");
    assert.ok(confirmed.prompt.includes(pending.content));
  } finally {
    await topics?.close();
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("supplemental facts respect the ordinary limit, byte budget and explicit search semantics", async () => {
  const f = await fixture();
  try {
    const service = new MemoryRecallService({ store: f.store, hubService: new HubService({ store: f.store }) });
    const intent = "Plan my workouts";
    const profile = memoryMessageProfile(intent, null, { personalChat: true });
    const options = { intent, profile, personalChat: true };
    const add = content => memory(f.store, { content, primaryTopic: "fitness_health" });
    const oversized = add("资料".repeat(600));
    for (let i = 0; i < 6; i++) add("活动 " + i);
    add("活动 0");
    const hit = add("Plan my workouts on weekends.");
    const first = await service.startup(f.scope, options);
    assert.equal(first.selectedIds[0], hit.id);
    assert.equal(first.diagnostics.topicFactIds.length, 3);
    assert.equal(new Set(first.memories.map(m => m.content)).size, 4);
    assert.ok(!first.selectedIds.includes(oversized.id));
    assert.deepEqual((await service.turn(intent, f.scope, { ...options, limit: 1 })).selectedIds, [hit.id]);
    assert.deepEqual((await service.explicitSearch(intent, f.scope)).selectedIds, [hit.id]);
    for (const greeting of ["", "你好"]) {
      assert.deepEqual((await service.startup(f.scope, { ...options, intent: greeting })).memories, []);
    }
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("opening a v24 database without preference indexes backfills existing rules before message dispatch", async () => {
  const f = await fixture();
  const id = "session:upgrade-preferences";
  try {
    createRecallProjectChat(f, id, f.scope.projectId);
    const preference = memory(f.store, { kind: "preference", ownerType: "project", ownerId: f.scope.projectId,
      content: "Always include a concise summary.", appliesTo: ["all"], deliveryMode: "applicable_preference" });
    prepareLegacySchemaFixture(f.store.db);
    f.store.db.run(`DROP TABLE memory_preference_terms;
      DROP TABLE memory_preference_rules;
      DELETE FROM data_migrations WHERE migration_id='preference-selection-explicit-writes-v2';
      PRAGMA user_version=24;`);
    await f.store.close();
    f.store = new CorptieStore({ dbPath: f.dbPath, configPath: f.configPath });
    await f.store.initialize();
    const { store, recallService, sessionBindingRepository } = recallDispatchPorts(f.store);
    const prompts = [];
    const registry = new AgentProviderRegistry([new CallbackAgentProvider({
      id: "test-provider", displayName: "Test", transport: "test",
      capabilities: [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND]
    }, { send: async (_reference, _message, context) => {
      prompts.push(context.sessionContext.prompt);
      return { delivery: "accepted", turnId: "turn:upgrade" };
    } })]);
    const service = createSessionApplicationComposition({ store, agentProviderRegistry: registry,
      sessionBindingRepository, memoryRecallService: recallService, assertForkDispatchAllowed: () => {},
      assertSessionRecoveryMessageBoundary: () => {}, resolveContextReferences: async () => null,
      mcpAssignmentRevisionForAgent: () => null, emitEvent: () => {} });
    await sendWithAudit(service, id, { text: "继续" });
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0].includes(preference.content));
    await drainDispatchAudits(store);
    assert.ok(f.store.listMemoryRecallAudit({sessionId: id}).some(row => row.selectedIds.includes(preference.id)
      && row.diagnostics.injection.status === "provider_accepted"));
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("automatically applied Memory reaches a Provider turn and its Session Detail audit", async () => {
  const f = await fixture();
  try {
    const sourceSessionId = "session:memory-source";
    const sessionId = "session:memory-target";
    f.store.createSession({ id: sourceSessionId, title: "Memory Source", provider: "test-provider",
      status: "running", sessionKind: "assistantChat", agentId: f.scope.agentId });
    createRecallProjectChat(f, sessionId, f.scope.projectId);
    f.store.upsertTimelineItemProjection(sourceSessionId, { id: "item:preference", type: "userMessage", text: "以后提交代码前先运行本地测试" });
    f.store.appendSessionEvent({ eventId: "preference:source", producer: "user", source: { type: "desktop" }, sessionId: sourceSessionId,
      type: "SessionUserMessageCreated", payload: { message: { id: "item:preference",
        text: "以后提交代码前先运行本地测试" } } });
    const [candidate] = await new MemoryExtractor({ store: f.store, classifyMany: async (events) => [{
      retention: { basis: "personal_preference", evidenceIndex: 0 },
      eventSequence: events[0].sequence, evidence: events[0].text, content: events[0].text,
      kind: "preference", scope: "global", scopeRationale: "Across sessions",
      rationale: "User preference", confidence: 0.8, conflict: false, primaryTopic: "programming"
    }] }).extractFromSession(sourceSessionId);
    assert.equal(candidate.promotion_status, "active");
    const { store, hubService, recallService, sessionBindingRepository } = recallDispatchPorts(f.store);
    const staticOptions = createCollaborationProviderOptions({
      agentContextService: new AgentContextService({ store, hubService, recallService }),
      collaborationMcpServerPath: "/runtime/mcp.mjs", port: 12345,
      environmentName: "development"
    });
    const bootstrap = await staticOptions.collaborationProviderRuntimeOptionsWithAgentContext(
      f.scope.agentId, { sessionId, projectId: f.scope.projectId }
    );
    assert.doesNotMatch(bootstrap.developerInstructions, /以后提交代码前先运行本地测试/);
    assert.deepEqual(f.store.listMemoryRecallAudit({ sessionId }), []);
    let providerContext;
    const registry = new AgentProviderRegistry([new CallbackAgentProvider({
      id: "test-provider", displayName: "Test Provider", transport: "test",
      capabilities: [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND]
    }, {
      send: async (_reference, _message, context) => {
        providerContext = context.sessionContext;
        return { turnId: "turn:memory", delivery: "accepted" };
      }
    })]);
    const service = createSessionApplicationComposition({
      store, agentProviderRegistry: registry, sessionBindingRepository,
      assertForkDispatchAllowed: () => {},
      assertSessionRecoveryMessageBoundary: () => {},
      memoryRecallService: recallService,
      resolveContextReferences: async () => null,
      mcpAssignmentRevisionForAgent: () => null,
      emitEvent: () => {}
    });
    await sendWithAudit(service, sessionId, { text: "提交之前怎么验证？" });
    assert.deepEqual(f.store.listMemoryRecallAudit({ sessionId }), []);
    await drainDispatchAudits(store);
    assert.match(providerContext.prompt, /以后提交代码前先运行本地测试/);
    const audit = f.store.listMemoryRecallAudit({ sessionId }).find(a => a.selectedIds.includes(candidate.id));
    const presented = presentMemoryRecallAudit(f.store, audit);
    assert.equal(presented.phase, "applicable_preference");
    assert.equal(presented.injectionStatus, "provider_accepted");
    assert.equal(presented.selectedEntries[0].content, "以后提交代码前先运行本地测试");
    await sendWithAudit(service, sessionId, { text: "提交之前怎么验证？" });
    await drainDispatchAudits(store);
    const nextAudit = f.store.listMemoryRecallAudit({ sessionId }).find(a => a.id !== audit.id && a.selectedIds.includes(candidate.id));
    assert.equal(nextAudit.phase, "applicable_preference");
    assert.equal(presentMemoryRecallAudit(f.store, nextAudit).injectionStatus, "provider_accepted");
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("user-saved Global preferences reach existing Sessions across Projects on unrelated Turns", async () => {
  const f = await fixture();
  try {
    createRecallProjectChat(f, "session:existing-a", f.scope.projectId);
    const { store, recallService, sessionBindingRepository } = recallDispatchPorts(f.store);
    const earlierStartup = await recallService.startup({
      sessionId: "session:existing-a", projectId: f.scope.projectId, agentId: f.scope.agentId
    });
    await recallService.markInjection(earlierStartup, "not_selected");
    const preference = memory(f.store, { ownerType: "global", ownerId: "user:local",
      kind: "preference", content: "Do all development before running one combined test pass.",
      confidence: 0.5, autoApplied: false, appliedAt: "2026-10-08T07:11:54.053Z",
      primaryTopic: "programming", appliesTo: ["development"], deliveryMode: "applicable_preference" });
    const irrelevant = memory(f.store, { ownerType: "global", ownerId: "user:local",
      kind: "fact", content: "An unrelated project fact." });
    f.store.createProject({ id: "work:other", name: "Other", contributorAgentIds: [f.scope.agentId] });
    const sessions = [
      { id: "session:existing-a", projectId: f.scope.projectId },
      { id: "session:existing-b", projectId: "work:other" }
    ];
    const delivered = [];
    const registry = new AgentProviderRegistry([new CallbackAgentProvider({
      id: "test-provider", displayName: "Test Provider", transport: "test",
      capabilities: [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND]
    }, { send: async (reference, _message, context) => {
      delivered.push({ sessionId: reference.sessionId, prompt: context.sessionContext.prompt });
      return { turnId: "turn:memory", delivery: "accepted" };
    } })]);
    for (const session of sessions) {
      if (session.id !== "session:existing-a") createRecallProjectChat(f, session.id, session.projectId);
      const service = createSessionApplicationComposition({ store,
        agentProviderRegistry: registry, sessionBindingRepository,
        assertForkDispatchAllowed: () => {}, assertSessionRecoveryMessageBoundary: () => {},
        memoryRecallService: recallService,
        memoryTopicService: { cachedProfile: () => ({ topics: ["programming"], contexts: ["development"] }) },
        resolveContextReferences: async () => null,
        mcpAssignmentRevisionForAgent: () => null, emitEvent: () => {} });
      await sendWithAudit(service, session.id, { text: "hi" });
      await sendWithAudit(service, session.id, { text: "ok" });
      await drainDispatchAudits(store);
      const audits = f.store.listMemoryRecallAudit({ sessionId: session.id });
      const pinned = audits.filter((audit) => audit.phase === "applicable_preference");
      assert.equal(pinned.length, 2);
      assert.ok(pinned.every((audit) => audit.selectedIds.includes(preference.id)
        && audit.diagnostics.injection.status === "provider_accepted"));
      assert.ok(presentSessionMemoryHits(f.store, session.id).some((entry) => entry.id === preference.id));
    }
    assert.equal(delivered.length, 4);
    assert.ok(delivered.every(({ prompt }) => prompt.includes(preference.content)));
    assert.ok(delivered.filter((_, index) => index % 2 === 1)
      .every(({ prompt }) => !prompt.includes(irrelevant.content)));
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("pre-compaction preservation, consolidation audit/rollback, and recall audit survive reconnect", async () => {
  const f = await fixture();
  try {
    const lifecycle = new MemoryLifecycleService({ store: f.store });
    const checkpoint = lifecycle.preserveBeforeCompaction({
      sessionId: "session:recall", content: "Recover this before compaction", sourceEventSeqs: [1, 2]
    });
    const second = memory(f.store, {
      ownerType: "workerSession", ownerId: "session:worker-recall", workerSessionId: "session:worker-recall",
      sourceSessionId: "session:recall", content: "Second trusted checkpoint"
    });
    const consolidated = lifecycle.consolidate({
      memoryIds: [checkpoint.id, second.id], content: "Consolidated recoverable context"
    });
    assert.equal(f.store.getMemory(checkpoint.id).promotion_status, "superseded");
    lifecycle.rollbackConsolidation(consolidated.audit.id, "user:test");
    assert.equal(f.store.getMemory(checkpoint.id).promotion_status, "active");
    assert.equal(f.store.getMemory(consolidated.memory.id).promotion_status, "rolled_back");

    const untrusted = memory(f.store, {
      ownerType: "workerSession", ownerId: "session:worker-recall", workerSessionId: "session:worker-recall",
      sourceSessionId: "session:recall", content: "untrusted",
      sourceType: "extracted", trustLevel: "untrusted"
    });
    assert.throws(
      () => lifecycle.consolidate({ memoryIds: [untrusted.id, second.id], content: "must fail" }),
      { code: "UNTRUSTED_MEMORY_PROMOTION_FORBIDDEN" }
    );

    await new MemoryRecallService({
      store: f.store, hubService: new HubService({ store: f.store })
    }).turn("hello", f.scope);
    await f.store.close();
    f.store = new CorptieStore({ dbPath: f.dbPath, configPath: f.configPath });
    await f.store.initialize();
    assert.equal(f.store.getMemory(checkpoint.id).content, "Recover this before compaction");
    assert.equal(f.store.listMemoryRecallAudit({ sessionId: "session:recall" }).length, 1);
    assert.ok(f.store.listMemoryAudit({ memoryId: consolidated.memory.id }).some((entry) => entry.action === "rollback_consolidation"));
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("one provider-neutral Memory tool contract exposes search/get/update/revoke to every Tool Host", () => {
  const names = memoryDynamicTools.map((tool) => tool.name);
  assert.deepEqual(names, [
    "corptie_memory_search", "corptie_memory_get", "corptie_memory_list",
    "corptie_memory_remember", "corptie_memory_update", "corptie_memory_revoke"
  ]);
  const search = memoryDynamicTools.find((tool) => tool.name === "corptie_memory_search");
  assert.equal(search.inputSchema.properties.deep_recall.type, "boolean");
  assert.ok(!names.some((name) => /codex|claude|openclacky/i.test(name)));
});

test("applicable preferences honor Project and Worker Session scope and delivery context", async () => {
  const f = await fixture();
  try {
    const base = { kind:"preference", content:"Batch tests", appliesTo:["development"], deliveryMode:"applicable_preference" };
    f.store.createMemory({...base, ownerType:"global", ownerId:"user:local"});
    f.store.createMemory({...base, content:"Project exception", ownerType:"project", ownerId:f.scope.projectId});
    const exception = f.store.createMemory({...base, content:"Task exception", ownerType:"workerSession", ownerId:f.scope.workerSessionId, sourceSessionId:f.scope.sessionId});
    const service = new MemoryRecallService({store:f.store,hubService:new HubService({store:f.store})});
    const contexts = {contexts:["development"]};
    assert.deepEqual(service.applicablePreferences(f.scope, contexts).memories.map(m=>m.owner_type), ["global","project","workerSession"]);
    assert.deepEqual(service.applicablePreferences({}, contexts).memories.map(m=>m.owner_type), ["global"]);
    assert.equal(service.applicablePreferences(f.scope,{contexts:["fitness"]}),null);
    const terms = () => f.store.selectAll("SELECT owner_type, owner_id FROM memory_preference_terms WHERE id=?", [exception.id]);
    assert.deepEqual(terms().map(row => [row.owner_type, row.owner_id]), [["workerSession", f.scope.workerSessionId]]);
    assert.throws(() => service.applicablePreferences({ ...f.scope, sessionId: f.scope.workerSessionId }, contexts),
      { code: "MEMORY_SCOPE_MISMATCH" });
    // Stale index entries must not turn a private preference into a global one.
    f.store.db.run("UPDATE memory_preference_terms SET owner_type='global',owner_id='user:local' WHERE id=?", [exception.id]);
    assert.deepEqual(service.applicablePreferences({}, contexts).memories.map(m => m.owner_type), ["global"]);
  } finally { await f.store.close(); await rm(f.directory,{recursive:true,force:true}); }
});

test("recall pins the selected revision across edits and repeated references", async () => {
  const f = await fixture();
  try {
    const original = memory(f.store, { content: "Original text", primaryTopic: "engineering" });
    const edited = f.store.updateMemory(original.id, {primaryTopic: "planning"});
    const cleared = f.store.updateMemory(original.id, {primaryTopic: null, content: "Revised text"});
    f.store.touchMemory(original.id);
    const restored = f.store.updateMemory(original.id, {content: original.content});
    const service = new MemoryRecallService({store:f.store,hubService:new HubService({store:f.store})});
    const decision = service.recordDecision({sessionId:f.scope.sessionId,phase:"turn",mode:"auto",reason:"race",
      scope:f.scope,selected:[edited],candidates:[cleared]});
    assert.equal(decision.memories[0].content,original.content);
    assert.equal(restored.snapshot_revision,4);
    const versions = f.store.selectAll("SELECT delta_json FROM memory_versions WHERE memory_id=? ORDER BY revision",[original.id]);
    assert.deepEqual(versions.slice(1).map(row=>JSON.parse(row.delta_json)),[
      {primaryTopic:"planning"},{content:"Revised text",primaryTopic:null},{content:original.content}
    ]);
    const [audit] = f.store.listMemoryRecallAudit({sessionId:f.scope.sessionId});
    assert.equal(audit.diagnostics.selectedEntries[0].primaryTopic,"planning");
    assert.equal(audit.diagnostics.candidateEntries[0].content,"Revised text");
  } finally {
    await f.store.close();
    await rm(f.directory,{recursive:true,force:true});
  }
});

test("reliable sends share immutable preference versions while audit projection is suspended, then resume after reopening", async () => {
  const f = await fixture();
  const id = "session:reliable";
  try {
    createRecallProjectChat(f, id, f.scope.projectId);
    f.store.db.run("UPDATE sessions SET status='complete' WHERE id=?", [id]);
    const preferences = Array.from({length: 40}, (_, i) => memory(f.store, {
      id: "dispatch-" + String(i).padStart(2, "0"), ownerType: "global", ownerId: "user:local", kind: "preference", content: `dispatch preference ${i}`,
      appliesTo: ["all"], deliveryMode: "applicable_preference"
    }));
    const { store, recallService, sessionBindingRepository } = recallDispatchPorts(f.store);
    const reference = await sessionBindingRepository.resolve(id);
    const binding = f.store.getLogicalSessionByLegacySessionId(id).activeBinding;
    let sends = 0;
    const registry = new AgentProviderRegistry([new CallbackAgentProvider({
      id: "test-provider", displayName: "Test", transport: "test", capabilities: [AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND]
    }, {send: async (_ref, _input, context) => {
      assert.ok(context.sessionContext.prompt.includes(sends === 2 ? "revised preference" : preferences[0].content));
      assert.deepEqual(f.store.listMemoryRecallAudit({ sessionId: id }), []);
      return { delivery: "accepted", turnId: `turn:${++sends}` };
    }})]);
    const service = createSessionApplicationComposition({store, agentProviderRegistry: registry, sessionBindingRepository,
      assertForkDispatchAllowed: () => {}, assertSessionRecoveryMessageBoundary: () => {},
      memoryRecallService: recallService, resolveContextReferences: async () => null, mcpAssignmentRevisionForAgent: () => null,
      emitEvent: () => {}});
    for (let i = 0; i < 3; i++) {
      if (i === 2) f.store.updateMemory(preferences[0].id, { content: "revised preference" });
      const deliveryId = `delivery:${i}`;
      f.store.createUserMessageDelivery({deliveryId, messageId: `message:${i}`, sessionId: id, binding,
        agentId: f.scope.agentId, text: "hi", content: {text:"hi", images:[]}, source:{type:"desktop"}});
      const receipt = await service.sendMessageWithClaim(id, {text:"hi"}, {idempotencyKey:deliveryId}, async auditRecords => {
        const claimed = await store.beginMessageDispatch({sessionId:id, deliveryId, reference:{bindingId:reference.bindingId},
          startedAt:new Date().toISOString(), auditRecords});
        assert.equal(claimed.allowed,true,claimed.code);
      });
      assert.equal(receipt.delivery,"accepted");
      f.store.updateMessageDelivery(deliveryId, {status:"completed",providerAcknowledgedAt:new Date().toISOString()});
    }
    assert.equal(sends,3);
    const sets = f.store.selectAll("SELECT snapshot_id FROM memory_dispatch_audits WHERE phase='applicable_preference' ORDER BY rowid");
    assert.equal(sets[0].snapshot_id, sets[1].snapshot_id);
    assert.notEqual(sets[1].snapshot_id, sets[2].snapshot_id);
    await store.projectDispatchAudit();
    await f.store.close();
    f.store = new CorptieStore({ dbPath:f.dbPath, configPath:f.configPath });
    await f.store.initialize();
    const reopened = projectWorkspaceTestStore(f.store);
    await drainDispatchAudits(reopened);
    const audits = f.store.listMemoryRecallAudit({sessionId:id,memoryId:preferences[0].id});
    assert.equal(audits.length,3);
    assert.deepEqual(audits.map(a => a.diagnostics.selectedEntries.find(e => e.id===preferences[0].id).content),
      ["revised preference",preferences[0].content,preferences[0].content]);
    assert.ok(audits.every(a=>a.diagnostics.injection.status==="provider_accepted"));
    assert.equal(f.store.getMemory(preferences[0].id).usage_count,3);
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM memory_recall_audit_entries WHERE audit_id=? AND role='selected'",[sets[0].snapshot_id]).n,16);
    assert.equal(await reopened.hasDispatchAuditWork(),false);
  } finally {
    await f.store.close();
    await rm(f.directory,{recursive:true,force:true});
  }
});

test("reliable dispatch switches scoped rules without reintroducing an excluded preference through recall", async () => {
  const f = await fixture();
  try {
    const id = "session:preference-switch";
    createRecallProjectChat(f, id, f.scope.projectId);
    const add = (content, options = {}) => memory(f.store, { kind: "preference", ownerType: "project",
      ownerId: f.scope.projectId, content, appliesTo: ["development"], deliveryMode: "applicable_preference", ...options });
    const general = add("开发改完再集中测试");
    f.store.runInTransaction(() => {
      for (let i = 0; i < 501; i++) add("归档时保留流水号 " + i, { sourceType: "extracted", autoApplied: true });
    });
    const scoped = (content, preferenceScope, more = {}) => add(content, { sourceType: "extracted", autoApplied: true,
      structuredJson: { extraction: { role: "user", evidence: content, preferenceScope } }, ...more });
    const button = scoped("消息列表展开按钮放在右边", { module:["消息列表"], workflow:["展开"] }, {confidence:0.5});
    const queue = scoped("投递队列需要幂等入队", { module:["投递队列"] });
    const mobile = scoped("iOS 消息列表展开按钮使用原生交互", { platform:["ios"], module:["消息列表"] }, {deliveryMode:"on_demand"});
    const { store, recallService, sessionBindingRepository } = recallDispatchPorts(f.store);
    const prompts = [];
    const registry = new AgentProviderRegistry([new CallbackAgentProvider({
      id:"test-provider", displayName:"Test", transport:"test", capabilities:[AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND]
    }, { send: async (_ref, _msg, context) => {
      prompts.push(context.sessionContext.prompt);
      return { delivery:"accepted", turnId:"turn:" + prompts.length };
    } })]);
    const service = createSessionApplicationComposition({ store, agentProviderRegistry:registry,
      sessionBindingRepository, memoryRecallService:recallService,
      memoryTopicService:{cachedProfile:()=>({contexts:["development"],keywords:["消息列表","iOS"]})},
      assertForkDispatchAllowed:()=>{}, assertSessionRecoveryMessageBoundary:()=>{},
      resolveContextReferences: async()=>null, mcpAssignmentRevisionForAgent:()=>null, emitEvent:()=>{} });
    for (const text of ["为什么这个展开按钮还在左边？","现在看后端投递队列","iOS 消息列表展开交互"]) {
      await sendWithAudit(service, id,{text});
    }
    await drainDispatchAudits(store);
    for (const [i, selected] of [[0,[button,general]],[1,[queue,general]],[2,[mobile,button,general]]]) {
      for (const entry of [button,queue,mobile,general]) assert.equal(prompts[i].includes(entry.content),selected.includes(entry));
      assert.ok(!prompts[i].includes("流水号"));
    }
    const audits = f.store.listMemoryRecallAudit({sessionId:id}).filter(row=>row.phase==="applicable_preference");
    assert.equal(audits.length,3);
    assert.ok(audits.every(row=>row.diagnostics.selectedBytes<=12288 && row.diagnostics.candidatesRead<10));
  } finally { await f.store.close(); await rm(f.directory,{recursive:true,force:true}); }
});

test("byte budget retains the task exception, collapses duplicate text and refreshes a manual scope edit", async () => {
  const f = await fixture();
  try {
    const recall = new MemoryRecallService({store:f.store, hubService:new HubService({store:f.store})});
    const save = (content, options = {}) => memory(f.store, { kind:"preference", deliveryMode:"applicable_preference",
      appliesTo:["all"], ownerType:"project", ownerId:f.scope.projectId, content, ...options });
    save("验证".repeat(3000));
    const general = save("先集中测试");
    const exception = save("当前任务逐项测试", {ownerType:"workerSession", ownerId:f.scope.workerSessionId, sourceSessionId:f.scope.sessionId});
    save("先集中测试", {ownerType:"global", ownerId:"user:local"});
    const scoped = save("仅在支付页面启用确认", { structuredJson:{preferenceScope:{module:["支付页面"]}} });
    const withoutAgent = {...f.scope, agentId:null};
    let result = recall.applicablePreferences(withoutAgent, {}, "打开支付页面");
    assert.deepEqual(new Set(result.selectedIds),new Set([general.id, exception.id, scoped.id]));
    assert.equal(result.diagnostics.duplicate,1);
    assert.equal(result.diagnostics.overBudget,1);
    f.store.updateMemory(scoped.id, {content:"仅在结算页面启用确认",structuredJson:{preferenceScope:{module:["结算页面"]}}});
    assert.ok(!recall.applicablePreferences(withoutAgent, {}, "打开支付页面").selectedIds.includes(scoped.id));
    result = recall.applicablePreferences(withoutAgent, {}, "打开结算页面");
    assert.ok(result.selectedIds.includes(scoped.id));
  } finally { await f.store.close(); await rm(f.directory,{recursive:true,force:true}); }
});

test("message memory lookup never aliases a reservation to a colliding physical Session", () => {
  const logicalSessionId = "session:reserved", physical = "session:history";
  const logical = { logicalSessionId, legacySessionId: null };
  const store = {
    getLogicalSession: id => id === logicalSessionId ? logical : null,
    getSession: id => ({ id, sessionKind: "projectChat", logicalSessionId: id === physical ? logicalSessionId : "session:foreign" })
  };
  assert.equal(resolveMemorySourceSession(store, logicalSessionId), null);
  logical.legacySessionId = physical;
  assert.equal(resolveMemorySourceSession(store, logicalSessionId), physical);
  assert.equal(resolveMemorySourceSession(store, physical), physical);
});
