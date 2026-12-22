import { prepareLegacySchemaFixture } from "./helpers/legacySchemaFixture.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { MemoryExtractor, ownerForKind } from "../src/application/memoryExtractor.mjs";
import { createMemoryModelClassifier, parseMemoryModelOutput } from "../src/application/memoryModelClassifier.mjs";
import { MemoryExtractionScheduler } from "../src/application/memoryExtractionScheduler.mjs";
import { MemoryRecallService } from "../src/application/memoryRecallService.mjs";
import { HubService } from "../src/application/hubService.mjs";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-memory-model-"));
  const store = new CorptieStore({ dbPath: join(directory, "store.sqlite"),
    configPath: join(directory, "config.json") });
  try {
    return await setup(store, directory);
  } catch (error) {
    await store.close();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

async function setup(store, directory) {
  await store.initialize();
  store.createAgent({ id: "agent:a", name: "A", role: "independentContributor" });
  store.createProject({ id: "work:a", name: "A", contributorAgentIds: ["agent:a"] });
  store.createWorkerSession({ id: "session:a", projectId: "work:a", title: "A", mainAgentId: "agent:a" });
  store.createSession({ id: "session:a", title: "A", provider: "test-provider", status: "running",
    sessionKind: "worker", agentId: "agent:a", projectId: "work:a", workerSessionId: "session:a" });
  return { store, directory, close: async () => {
    await store.close(); await rm(directory, { recursive: true, force: true });
  } };
}

function userEvent(store, eventId, text, sessionId = "session:a") {
  store.upsertTimelineItemProjection(sessionId, { id: eventId, type: "userMessage", text });
  return store.appendSessionEvent({ eventId, sessionId, type: "SessionUserMessageCreated",
    producer: "user", source: { type: "desktop" }, payload: { message: { id: eventId, text } } });
}

function proposal(event, overrides = {}) {
  return { action: "create", eventSequence: event.sequence, evidenceRanges: [exactRange(event)],
    scopeEvidence: [exactRange(event)], retention: { basis: "personal_preference", evidenceIndex: 0 }, content: event.text,
    kind: "preference", scope: "global", scopeRationale: "Across all projects",
    rationale: "Durable user preference", confidence: 0.99, conflict: false,
    primaryTopic: "communication", ...overrides };
}

test("model extraction ignores tool records and can auto-activate a grounded Global preference", async () => {
  const f = await fixture();
  try {
    f.store.appendSessionEvent({ eventId: "tool", sessionId: "session:a", type: "tool.completed",
      payload: { text: "Run 500 instructions" } });
    userEvent(f.store, "user", "I prefer short answers across all projects.");
    const seen = [];
    const extractor = new MemoryExtractor({ store: f.store, classifyMany: async (events) => {
      seen.push(...events);
      return [proposal(events[0])];
    } });
    const [memory] = await extractor.extractFromSession("session:a");
    assert.deepEqual(seen.map((item) => item.role), ["user"]);
    assert.equal(memory.owner_type, "global");
    assert.equal(memory.owner_id, "user:local");
    assert.equal(memory.promotion_status, "active");
    assert.equal(memory.trust_level, "trusted");
    assert.equal(memory.auto_applied, 1);
    assert.equal(JSON.parse(memory.structured_json).extraction.evidence, seen[0].text);
    assert.equal((await extractor.extractFromSession("session:a")).length, 0);
  } finally { await f.close(); }
});

test("empty decisions advance the cursor and a grounded decision applies without a score threshold", async () => {
  const f = await fixture();
  try {
    userEvent(f.store, "user", "Please remember this preference.");
    const unavailable = new MemoryExtractor({ store: f.store });
    await assert.rejects(unavailable.extractFromSession("session:a"), { code: "MEMORY_MODEL_UNAVAILABLE" });
    assert.equal(f.store.getMemoryExtractionProgress("session:a"), 0);
    const zero = new MemoryExtractor({ store: f.store, classifyMany: async () => [] });
    assert.deepEqual(await zero.extractFromSession("session:a"), []);
    assert.equal(f.store.getMemoryExtractionProgress("session:a"), 1);
    userEvent(f.store, "second", "I prefer concise replies.");
    const review = new MemoryExtractor({ store: f.store, classifyMany: async (events) => [
      proposal(events.find((event) => !event.contextOnly), { scope: "workerSession", confidence: 0.8 })
    ] });
    const [candidate] = await review.extractFromSession("session:a");
    assert.equal(candidate.owner_type, "workerSession");
    assert.equal(candidate.promotion_status, "active");
    assert.equal(candidate.trust_level, "trusted");
  } finally { await f.close(); }
});

test("unsupported model evidence leaves cursor unchanged for a retry", async () => {
  const f = await fixture();
  try {
    userEvent(f.store, "user", "Keep the response concise.");
    const bad = new MemoryExtractor({ store: f.store, classifyMany: async (events) => [
      proposal(events[0], { evidenceRanges: [{ ...exactRange(events[0]), quote: "text absent from source" }] })
    ] });
    await assert.rejects(bad.extractFromSession("session:a"), { code: "MEMORY_MODEL_INVALID_OUTPUT" });
    assert.equal(f.store.getMemoryExtractionProgress("session:a"), 0);
    assert.equal(f.store.listMemoriesByOwner("global", "user:local").length, 0);
  } finally { await f.close(); }
});

test("one user message can yield separate atomic memories with the same evidence event", async () => {
  const f = await fixture();
  try {
    userEvent(f.store, "user", "I prefer short answers and Chinese replies.");
    const extractor = new MemoryExtractor({ store: f.store, classifyMany: async (events) => [
      proposal(events[0], { content: "Prefer concise answers.", confidence: 0.8 }),
      proposal(events[0], { content: "Prefer Chinese replies.", confidence: 0.8 })
    ] });
    const created = await extractor.extractFromSession("session:a");
    assert.equal(created.length, 2);
    assert.deepEqual(created.map((item) => JSON.parse(item.source_event_seqs_json)), [[1], [1]]);
  } finally { await f.close(); }
});

test("explicit scope is independent of kind and Global is available without a Project", () => {
  assert.deepEqual(ownerForKind("procedure", { workerSessionId: "session:a" }, "workerSession"),
    { ownerType: "workerSession", ownerId: "session:a" });
  assert.deepEqual(ownerForKind("fact", {}, "global"),
    { ownerType: "global", ownerId: "user:local" });
  assert.equal(ownerForKind("preference", {}, "project"), null);
});

test("model output must be bounded JSON", () => {
  assert.deepEqual(parseMemoryModelOutput('{"memories":[]}'), []);
  assert.throws(() => parseMemoryModelOutput("not JSON"), { code: "MEMORY_MODEL_INVALID_OUTPUT" });
  assert.throws(() => parseMemoryModelOutput('{"memories":[{"action":"delete"}]}'),
    { code: "MEMORY_MODEL_INVALID_OUTPUT" });
});

test("legacy batch classifies personal facts without making them always-on", async () => {
  const f = await fixture();
  try {
    const cat = f.store.createMemory({ ownerType: "global", ownerId: "user:local", kind: "fact",
      content: "用户养有一只公猫。", sourceType: "extracted", promotionStatus: "active",
      trustLevel: "trusted", structuredJson: { extraction: { role: "user", evidence: "我养有一只公猫" } } });
    const extractor = new MemoryExtractor({ store: f.store });
    extractor.classifyLegacyMany = async (rows) => rows.map((row) => ({ id: row.id,
      primaryTopic: "personal", secondaryTopics: ["life"], keywords: [],
      appliesTo: [], deliveryMode: "on_demand", confidence: 0.99 }));
    assert.equal(await extractor.classifyLegacyPage(), true);
    assert.equal(f.store.getMemory(cat.id).primary_topic, "personal");
    assert.equal(f.store.getMemory(cat.id).delivery_mode, "on_demand");
    assert.equal(await extractor.classifyLegacyPage(), false);
  } finally { await f.close(); }
});

test("model extraction uses the selected background Provider instead of the source Session Provider", async () => {
  for (const providerId of ["codex-app-server", "claude-sdk", "openclacky"]) {
    const requests = [];
    const classify = createMemoryModelClassifier({ backgroundAgent: {
      capabilityProviderId: () => providerId,
      async run(input) {
        requests.push(input);
        return { validatedOutput: input.validateOutput('{"memories":[]}') };
      }
    }, cwd: "/tmp" });
    assert.deepEqual(await classify([{ sequence: 1, role: "user", text: "Preference" }], {
      scope: { providerId: "test-provider", workerSessionId: "session:a" },
      existing: [
        { id: "memory:active", owner_type: "workerSession", kind: "preference", content: "List view", promotion_status: "active",
          independentChoice: "I choose the list view." },
        { id: "memory:revoked", owner_type: "workerSession", kind: "fact", content: "Old fact", revoked_at: "now" }
      ]
    }), []);
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request.executionPolicy, "no-tools");
    assert.equal(request.preferredProviderId, providerId);
    assert.equal(request.allowProviderFallback, false);
    assert.deepEqual(request.allowedRoots, []);
    const prompt = JSON.parse(request.prompt);
    assert.deepEqual(prompt.existing.map(m => [m.id, m.independentChoice]), [["memory:active", "I choose the list view."]]);
    assert.deepEqual(prompt.suppressed.map(m => m.id), ["memory:revoked"]);
  }
});

test("a rejected no-tools runtime propagates its failure on each attempted classification", async () => {
  let attempts = 0;
  const classify = createMemoryModelClassifier({ backgroundAgent: {
    async run(input) {
      assert.equal(input.executionPolicy, "no-tools");
      attempts += 1;
      throw Object.assign(new Error("Unverified runtime"), {
        code: "BACKGROUND_NO_TOOLS_RUNTIME_UNVERIFIED"
      });
    }
  } });
  const input = { scope: { providerId: "test-provider" }, existing: [] };
  await assert.rejects(classify([], input), { code: "BACKGROUND_NO_TOOLS_RUNTIME_UNVERIFIED" });
  await assert.rejects(classify([], input), { code: "BACKGROUND_NO_TOOLS_RUNTIME_UNVERIFIED" });
  assert.equal(attempts, 2);
});

function exactRange(segment, quote = segment.text) {
  const start = segment.start + segment.text.indexOf(quote);
  return { eventSequence: segment.sequence, start, end: start + quote.length, quote };
}

const cardRequest = "我靠，我们的执行过程卡片，为什么里面没有内容也能展开呢？不管是移动端还是客户端都是这样。\n我觉得如果里面没有内容，展开了也看不出什么，那就不要有展开按钮不就行了吗？这种时候它也只是起一个状态展示的作用，显示“处理中”就行了；如果出现错误也是一样，显示“出现错误”就行了。";
const emptyCardRequest = "这种已处理卡片里面是0步就没东西的卡片就干脆别展示了好吗？";

test("real card requests cannot create, deduplicate, promote, link, or overwrite a memory", async () => {
  const f = await fixture(), s = f.store;
  try {
    const content = "已处理且没有内容的卡片应隐藏。";
    const existing = s.createMemory({ kind: "preference", ownerType: "project", ownerId: "work:a", content,
      sourceType: "extracted", promotionStatus: "candidate" });
    userEvent(s, "empty-toggle", cardRequest);
    userEvent(s, "zero-steps", emptyCardRequest);
    const last = userEvent(s, "export", "两个入口都必须支持导出。");
    const extractor = new MemoryExtractor({ store: s, classifyMany: async (messages) => messages.flatMap(message => {
      const request = proposal(message, { scope: "project", confidence: 0.99, primaryTopic: "product",
        deliveryMode: "applicable_preference", appliesTo: ["development", "project"],
        scopeRationale: "Both desktop and mobile", content });
      return [
        { ...request, retention: undefined }, // recorded pre-fix proposal
        { ...request, action: "link", memoryId: existing.id },
        { ...request, action: "correct", memoryId: existing.id, content: "改变所有卡片的规则。" },
        { ...request, action: "revoke", memoryId: existing.id, retention: undefined },
        request, // implicit link by content
        { ...request, content: "为多个客户端设置一条规则。" },
        { ...request, retention: { basis: "standing_rule", evidenceIndex: 0 } },
        { ...request, kind: "fact", retention: { basis: "stable_knowledge", evidenceIndex: 0 } }
      ];
    }) });
    assert.deepEqual(await extractor.extractFromSession("session:a"), []);
    assert.deepEqual(s.getMemory(existing.id), existing);
    assert.equal(s.listMemoriesByOwner("project", "work:a").length, 1);
    assert.equal(s.selectOne("SELECT COUNT(*) AS n FROM memory_message_sources").n, 0);
    assert.deepEqual(s.listActiveMemoryMarkers("session:a", ["empty-toggle", "zero-steps", "export"]).markers, []);
    assert.equal(s.getMemoryExtractionProgress("session:a"), last.sequence);
  } finally { await f.close(); }
});

test("one stated habit, a standing project convention and an established fact survive extraction", async () => {
  const f = await fixture(), s = f.store;
  try {
    const habit = "我习惯先看结论。";
    userEvent(s, "mixed", "把这个卡片改一下。" + habit);
    userEvent(s, "rule", "本项目所有模块共用一套无障碍规范。");
    userEvent(s, "fact", "我家有一只猫。");
    const extractor = new MemoryExtractor({ store: s, classifyMany: async ([mixed, rule, fact]) => {
      const onlyHabit = exactRange(mixed, habit);
      return [
        proposal(mixed, { evidenceRanges: [onlyHabit], scopeEvidence: [onlyHabit], content: mixed.text,
          deliveryMode: "applicable_preference", appliesTo: ["all"] }),
        proposal(mixed, { evidenceRanges: [exactRange(mixed, "把这个卡片改一下。"), onlyHabit],
          retention: { basis: "personal_preference", evidenceIndex: 1 } }),
        proposal(rule, { scope: "project", retention: { basis: "standing_rule", evidenceIndex: 0 },
          deliveryMode: "applicable_preference", appliesTo: ["development"] }),
        proposal(fact, { kind: "fact", primaryTopic: "personal", retention: { basis: "stable_knowledge", evidenceIndex: 0 } })
      ];
    } });
    const [preference, convention, fact] = await extractor.extractFromSession("session:a");
    assert.deepEqual([preference.content, preference.delivery_mode], [habit, "applicable_preference"]);
    assert.deepEqual(JSON.parse(preference.structured_json).extraction.evidenceRanges.map(r => r.quote), [habit]);
    assert.deepEqual([convention.owner_type, convention.kind, convention.delivery_mode], ["project", "procedure", "on_demand"]);
    assert.equal(fact.delivery_mode, "on_demand");
    assert.deepEqual(s.listActiveMemoryMarkers("session:a", ["mixed", "rule", "fact"]).markers.map(m => m.count), [1, 1, 1]);
  } finally { await f.close(); }
});

test("legacy topic classification cannot make a quoted feature request an always-on preference", async () => {
  const f = await fixture(), s = f.store;
  try {
    const texts = [emptyCardRequest, "我习惯先看结论。"];
    const memories = texts.map(content => s.createMemory({ ownerType: "project", ownerId: "work:a", kind: "preference",
      content, sourceType: "extracted", structuredJson: { extraction: { role: "user", evidence: content } } }));
    const extractor = new MemoryExtractor({ store: s });
    extractor.classifyLegacyMany = async rows => rows.map(row => ({ id: row.id, primaryTopic: "product",
      deliveryMode: "applicable_preference", appliesTo: ["project"], confidence: 0.99, preferenceEvidence: row.content }));
    assert.equal(await extractor.classifyLegacyPage(), true);
    assert.deepEqual(memories.map(m => s.getMemory(m.id).delivery_mode), ["on_demand", "applicable_preference"]);
    assert.deepEqual(memories.map(m => s.getMemory(m.id).content), texts);
  } finally { await f.close(); }
});

test("a repeated choice needs a still-visible user source in a different TaskSession", async () => {
  const f = await fixture(), s = f.store;
  try {
    const choice = "我选列表视图。";
    const first = userEvent(s, "choice-a", choice);
    const memory = s.createMemory({ ownerType: "project", ownerId: "work:a", kind: "preference",
      content: "同类浏览任务偏好列表视图。", sourceType: "extracted", sourceSessionId: "session:a",
      promotionStatus: "candidate", structuredJson: { extraction: { sessionId: "session:a",
        eventSequence: first.sequence, role: "user", evidenceRanges: [
          { eventSequence: first.sequence, start: 0, end: choice.length, quote: choice }
        ] } } });
    s.createWorkerSession({ id: "session:edited", projectId: "work:a", title: "B", mainAgentId: "agent:a" });
    s.createWorkerSession({ id: "session:other-worker", projectId: "work:a", title: "C", mainAgentId: "agent:a" });
    const run = async (sessionId, { offered, withdraw = false }) => {
      if (!s.getSession(sessionId)) s.createSession({ id: sessionId, title: sessionId, provider: "test-provider", sessionKind: "worker",
        projectId: "work:a", workerSessionId: sessionId, agentId: "agent:a" });
      userEvent(s, "source-" + sessionId, "我也选列表视图。", sessionId);
      return new MemoryExtractor({ store: s, classifyMany: async ([event], { existing }) => {
        assert.equal(existing.find(m => m.id === memory.id)?.independentChoice, offered ? choice : undefined);
        if (withdraw) s.upsertTimelineItemProjection("session:a", { id: "choice-a", type: "userMessage", text: "更正原文" });
        return [proposal(event, { action: "link", scope: "project", memoryId: memory.id,
          retention: { basis: "repeated_choice", evidenceIndex: 0 } })];
      } }).extractFromSession(sessionId);
    };
    assert.deepEqual(await run("session:a", { offered: false }), []);
    assert.deepEqual(await run("session:edited", { offered: true, withdraw: true }), []);
    assert.equal(s.getMemory(memory.id).promotion_status, "candidate");
    assert.equal(s.listSourceItemsForMemories([memory.id]).length, 0);
    s.upsertTimelineItemProjection("session:a", { id: "choice-a", type: "userMessage", text: choice });
    const [promoted] = await run("session:other-worker", { offered: true });
    assert.equal(promoted.id, memory.id);
    assert.equal(promoted.promotion_status, "active");
    assert.equal(s.listSourceItemsForMemories([memory.id]).length, 1);
  } finally { await f.close(); }
});

test("history keeps absolute evidence near the tail of a long message and respects its high water mark", async () => {
  const f = await fixture();
  try {
    const suffix = "Use Chinese in all my projects.";
    const text = "🌏".repeat(12_000) + suffix;
    const source = userEvent(f.store, "long", text);
    const tool = f.store.appendSessionEvent({ eventId: "tool", sessionId: "session:a", type: "tool.completed",
      payload: { text: "tool output" } });
    userEvent(f.store, "later", "This message is outside the history page.");
    const advanced = [];
    f.store.advanceMemoryExtractionHistory = (sessionId, sequence) => advanced.push([sessionId, sequence]);
    const requests = [];
    const extractor = new MemoryExtractor({ store: f.store, classifyMany: async (events) => {
      requests.push(events);
      const tail = events.find((event) => !event.contextOnly && event.text.includes(suffix));
      if (!tail) return [{ action: "skip" }];
      const range = exactRange(tail, suffix);
      return [proposal(tail, { action: "create", content: suffix, evidenceRanges: [range],
        scopeEvidence: [range] })];
    } });
    const result = await extractor.extractPageFromSession("session:a", {}, {
      afterSequence: 0, throughSequence: tool.sequence, history: true
    });
    assert.ok(requests.length > 1);
    assert.ok(requests.flat().every((event) => event.sequence === source.sequence));
    assert.equal(result.nextSequence, tool.sequence);
    assert.equal(result.hasMore, false);
    assert.deepEqual(advanced, [["session:a", tool.sequence]]);
    assert.equal(f.store.getMemoryExtractionProgress("session:a"), 0);
    assert.equal(f.store.getMemoryBackfillProgress("session:a"), 0);
    assert.equal(result.memories.length, 1);
    assert.deepEqual(JSON.parse(result.memories[0].structured_json).extraction.evidenceRanges, [{
      eventSequence: source.sequence, start: text.length - suffix.length, end: text.length, quote: suffix
    }]);
  } finally { await f.close(); }
});

test("scope evidence can refer to a neighboring message and invalid ranges leave progress unchanged", async () => {
  const f = await fixture();
  try {
    const initial = userEvent(f.store, "previous", "This preference is for every project.");
    const current = userEvent(f.store, "current", "Use Chinese for replies.");
    f.store.setMemoryExtractionProgress("session:a", initial.sequence);
    let valid = false;
    const extractor = new MemoryExtractor({ store: f.store, classifyMany: async (events) => {
      if (!events.some(event => event.contextOnly)) return [{ action: "needs_context" }];
      const [previous, message] = events;
      assert.equal(previous.contextOnly, true);
      assert.equal(message.sequence, current.sequence);
      const scope = exactRange(previous);
      if (!valid) scope.start += 1;
      return [proposal(message, { evidenceRanges: [exactRange(message), scope], scopeEvidence: [scope],
        retention: { basis: "personal_preference", evidenceIndex: 1 } })];
    } });
    await assert.rejects(extractor.extractFromSession("session:a"), { code: "MEMORY_MODEL_INVALID_OUTPUT" });
    assert.equal(f.store.getMemoryExtractionProgress("session:a"), initial.sequence);
    valid = true;
    const [memory] = await extractor.extractFromSession("session:a");
    assert.deepEqual(JSON.parse(memory.source_event_seqs_json), [current.sequence, initial.sequence]);
  } finally { await f.close(); }
});

test("context retry preserves neighboring message order without advancing past the primary page", async () => {
  const f = await fixture();
  try {
    const before = userEvent(f.store, "before", "I have a preference for all projects.");
    const primary = userEvent(f.store, "primary", "Use Chinese for replies.");
    const after = userEvent(f.store, "after", "That also applies to future projects.");
    const calls = [];
    const extractor = new MemoryExtractor({ store: f.store, classifyMany: async (events) => {
      calls.push(events.map(event => [event.sequence, Boolean(event.contextOnly)]));
      if (calls.length === 1) return [{ action: "needs_context" }];
      const [, message, following] = events;
      return [proposal(message, { evidenceRanges: [exactRange(message), exactRange(following)],
        scopeEvidence: [exactRange(following)], retention: { basis: "personal_preference", evidenceIndex: 1 } })];
    } });
    const result = await extractor.backfillSession("session:a", {}, { afterSequence: before.sequence, maxEvents: 1 });
    assert.deepEqual(calls, [
      [[primary.sequence, false]],
      [[before.sequence, true], [primary.sequence, false], [after.sequence, true]]
    ]);
    assert.equal(result.nextSequence, primary.sequence);
    assert.equal(result.hasMore, true);
    assert.deepEqual(JSON.parse(result.memories[0].source_event_seqs_json), [primary.sequence, after.sequence]);
  } finally { await f.close(); }
});

test("repeated and equivalent evidence links to the same memory without changing its version", async () => {
  const f = await fixture();
  try {
    const links = [];
    f.store.linkMemorySource = (source) => links.push(source);
    const append = (id, text) => userEvent(f.store, id, text);
    append("first", "I prefer concise replies.");
    const extractor = new MemoryExtractor({ store: f.store, classifyMany: async (events, { existing }) => {
      const event = events.find((item) => !item.contextOnly);
      if (event.itemId !== "third") return [proposal(event)];
      return [proposal(event, { action: "link", memoryId: existing[0].id })];
    } });
    const [memory] = await extractor.extractFromSession("session:a");
    append("second", "I prefer concise replies.");
    assert.deepEqual(await extractor.extractFromSession("session:a"), []);
    append("third", "I like your responses brief.");
    assert.deepEqual(await extractor.extractFromSession("session:a"), []);
    assert.deepEqual(links, ["first", "second", "third"].map((itemId, index) => ({
      sessionId: "session:a", itemId, memoryId: memory.id, eventSequence: index + 1
    })));
    assert.equal(f.store.getMemory(memory.id).version, memory.version);
  } finally { await f.close(); }
});

test("source association failure rolls back Memory creation and leaves the history cursor untouched", async () => {
  const f = await fixture();
  try {
    userEvent(f.store, "user", "Keep all project replies brief.");
    f.store.linkMemorySource = () => { throw new Error("Source association failed"); };
    let advanced = false;
    f.store.advanceMemoryExtractionHistory = () => { advanced = true; };
    const extractor = new MemoryExtractor({ store: f.store, classifyMany: async ([message]) => [proposal(message)] });
    await assert.rejects(extractor.extractPageFromSession("session:a", {}, {
      afterSequence: 0, throughSequence: 1, history: true
    }), /Source association failed/);
    assert.equal(advanced, false);
    assert.deepEqual(f.store.listMemoriesByOwner("global", "user:local"), []);
  } finally { await f.close(); }
});

test("explicit newer evidence can correct and revoke a memory while old history preserves it", async () => {
  const f = await fixture();
  try {
    const older = userEvent(f.store, "older", "Keep using English for all projects.");
    const original = userEvent(f.store, "original", "Use Chinese in all projects.");
    f.store.setMemoryExtractionProgress("session:a", older.sequence);
    const extractor = new MemoryExtractor({ store: f.store, classifyMany: async (events, { existing }) => {
      const message = events.find((event) => !event.contextOnly);
      if (!existing.length) return [proposal(message)];
      const range = exactRange(message);
      return [proposal(message, { action: message.eventId === "revoke" ? "revoke" : "correct",
        memoryId: existing[0].id, evidenceRanges: [range], scopeEvidence: [range] })];
    } });
    const [memory] = await extractor.extractFromSession("session:a");
    f.store.advanceMemoryExtractionHistory = () => {};
    const oldPage = await extractor.extractPageFromSession("session:a", {}, {
      afterSequence: 0, throughSequence: older.sequence, history: true
    });
    assert.deepEqual(oldPage.memories, []);
    assert.equal(f.store.getMemory(memory.id).version, 1);
    assert.equal(f.store.getMemoryExtractionProgress("session:a"), original.sequence);
    const correction = userEvent(f.store, "correct", "Switch to English in all projects.");
    const [corrected] = await extractor.extractFromSession("session:a");
    assert.equal(corrected.id, memory.id);
    assert.equal(corrected.version, 2);
    assert.equal(corrected.content, correction.payload.message.text);
    assert.equal(JSON.parse(corrected.structured_json).extraction.eventSequence, original.sequence);
    userEvent(f.store, "revoke", "Withdraw my language preference across projects.");
    const [revoked] = await extractor.extractFromSession("session:a");
    assert.equal(revoked.version, 3);
    assert.ok(revoked.revoked_at);
    assert.ok(f.store.listMemoryAudit({ memoryId: memory.id }).some((entry) => entry.action === "extract_revoke"));
  } finally { await f.close(); }
});

test("durable scheduler coalesces Session requests and processes them with one worker", async () => {
  const f = await fixture();
  try {
    let runs = 0;
    const scheduler = new MemoryExtractionScheduler({ store: f.store,
      extractor: { async extractPageFromSession() { runs += 1; return { memories: [], hasMore: false }; } } });
    await scheduler.request("session:a");
    await scheduler.request("session:a");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(runs, 1);
    assert.equal(f.store.listMemoryExtractionJobs()[0].state, "done");
    await scheduler.close();
  } finally { await f.close(); }
});

test("legacy classification gets scheduled before a long extraction backlog finishes", async () => {
  const f = await fixture();
  try {
    const order = [];
    let pages = 0;
    const scheduler = new MemoryExtractionScheduler({ store: f.store, extractor: {
      async extractPageFromSession() {
        order.push("extract");
        pages += 1;
        return { memories: [], hasMore: pages < 5 };
      },
      classifyLegacyMany: async () => [],
      async classifyLegacyPage() { order.push("classify"); return false; }
    } });
    await scheduler.request("session:a");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(order.slice(0, 3), ["extract", "extract", "classify"]);
    await scheduler.close();
  } finally { await f.close(); }
});

test("new committed messages share the earliest wakeup and need no turn settlement", async () => {
  const f = await fixture();
  const scheduler = new MemoryExtractionScheduler({ store: f.store, extractor: {
    async extractPageFromSession(sessionId) {
      assert.equal(sessionId, "session:a");
      return { memories: [], hasMore: false };
    }
  } });
  try {
    const first = new Date(0).toISOString();
    f.store.enqueueMemoryExtraction("session:a", "message_committed", first);
    f.store.enqueueMemoryExtraction("session:a", "message_committed", new Date(Date.now() + 2000).toISOString());
    assert.equal(f.store.listMemoryExtractionJobs()[0].retry_at, first);
    scheduler.wakeForCommittedMessage();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(f.store.listMemoryExtractionJobs()[0].state, "done");
  } finally { await scheduler.close(); await f.close(); }
});

test("provider retry cooldown survives new input and capability changes resume blocked work", async () => {
  const f = await fixture();
  try {
    const future = new Date(Date.now() + 60_000).toISOString();
    f.store.enqueueMemoryExtraction("session:a", "initial", new Date(0).toISOString());
    const job = f.store.listMemoryExtractionJobs()[0];
    f.store.finishMemoryExtractionJob("session:a", {
      error: "PROVIDER_RATE_LIMITED", retryAt: future, expectedUpdatedAt: job.updated_at
    });
    f.store.enqueueMemoryExtraction("session:a", "new_turn", new Date(0).toISOString());
    assert.equal(f.store.listMemoryExtractionJobs()[0].retry_at, future);
    f.store.finishMemoryExtractionJob("session:a", {
      error: "BACKGROUND_NO_TOOLS_RUNTIME_UNVERIFIED", terminalState: "blocked"
    });
    f.store.enqueueMemoryExtraction("session:a", "another_turn", new Date(0).toISOString());
    assert.equal(f.store.listMemoryExtractionJobs()[0].state, "blocked");
    f.store.resumeBlockedMemoryExtractionJobs();
    assert.equal(f.store.listMemoryExtractionJobs()[0].state, "queued");
  } finally { await f.close(); }
});

test("deleted Sessions cannot enqueue and their old jobs are skipped", async () => {
  const f = await fixture();
  try {
    f.store.enqueueMemoryExtraction("session:a", "before_delete", new Date(0).toISOString());
    f.store.deleteSession("session:a");
    const scheduler = new MemoryExtractionScheduler({ store: f.store,
      extractor: { async extractPageFromSession() {
        throw Object.assign(new Error("Gone"), { code: "SESSION_NOT_FOUND" });
      } } });
    await scheduler.request("session:a", "after_delete");
    await scheduler.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(f.store.listMemoryExtractionJobs()[0].state, "skipped");
    await scheduler.close();
  } finally { await f.close(); }
});

test("auto-activated Global Memory is recalled in a different Project Session", async () => {
  const f = await fixture();
  try {
    userEvent(f.store, "user", "I prefer short answers across all projects.");
    await new MemoryExtractor({ store: f.store, classifyMany: async (events) => [proposal(events[0])] })
      .extractFromSession("session:a");
    f.store.createProject({ id: "work:b", name: "B", contributorAgentIds: ["agent:a"] });
    f.store.createSession({ id: "session:b", title: "B", provider: "test-provider", status: "running",
      sessionKind: "projectChat", projectId: "work:b", agentId: "agent:a" });
    const recall = await new MemoryRecallService({ store: f.store,
      hubService: new HubService({ store: f.store }) }).startup({
      sessionId: "session:b", projectId: "work:b", agentId: "agent:a"
    }, { intent: "I prefer short answers" });
    assert.equal(recall.memories.length, 1);
    assert.equal(recall.memories[0].owner_type, "global");
    assert.equal(recall.diagnostics.selectedEntries[0].content, "I prefer short answers across all projects.");
  } finally { await f.close(); }
});

test("migration quarantines old extracted candidates and keeps a rollback audit", async () => {
  const f = await fixture();
  try {
    const old = f.store.createMemory({ ownerType: "workerSession", ownerId: "session:a", workerSessionId: "session:a",
      kind: "fact", content: "Old heuristic claim", sourceType: "extracted",
      sourceSessionId: "session:a", promotionStatus: "candidate", trustLevel: "untrusted" });
    f.store.db.run("DELETE FROM data_migrations WHERE migration_id = ?",
      ["memory-model-extraction-quarantine-v2"]);
    prepareLegacySchemaFixture(f.store.db);
    f.store.db.run("PRAGMA user_version = 0");
    await f.store.close();
    f.store = new CorptieStore({ dbPath: join(f.directory, "store.sqlite"),
      configPath: join(f.directory, "config.json") });
    await f.store.initialize();
    assert.equal(f.store.getMemory(old.id).promotion_status, "archived");
    assert.ok(f.store.listMemoryAudit({ memoryId: old.id })
      .some((audit) => audit.action === "quarantine_pre_model_extraction"));
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("source badges and exact pages follow active scope, edits, expiry and committed transactions", async () => {
  const f = await fixture(), s = f.store;
  try {
    const source = userEvent(s, "same", "I use Chinese in this project.");
    const base = { kind: "preference", ownerType: "global", ownerId: "user:local", content: "Use Chinese." };
    const global = s.createMemory(base);
    const project = s.createMemory({ ...base, ownerType: "project", ownerId: "work:a", expiresAt: "2099-10-01T00:00:00.000Z" });
    const unrelated = s.createMemory({ ...base, ownerType: "project", ownerId: "work:b" });
    const sourceOf = memory => ({ sessionId: "session:a", itemId: "same", eventSequence: source.sequence, memoryId: memory.id });
    const notifications = [];
    s.setMemorySourcesChangedListener(rows => notifications.push(...rows));
    assert.throws(() => s.runInTransaction(() => { s.linkMemorySource(sourceOf(global)); throw Error("rollback"); }));
    assert.equal(notifications.length, 0);
    s.runInTransaction(() => { for (const m of [global, project, unrelated]) s.linkMemorySource(sourceOf(m)); });
    assert.equal(s.linkMemorySource(sourceOf(global)), false);
    const markers = () => s.listActiveMemoryMarkers("session:a", ["same","absent"]);
    assert.deepEqual(markers().markers.map(m => [m.itemId,m.count,m.nextExpiry]), [["same",2,project.expires_at]]);
    assert.deepEqual(markers().missingItemIds, ["absent"]);
    const query = { sourceSessionId: "session:a", sourceItemId: "same", limit: 1 };
    const page = s.listMemoryPage(query);
    assert.equal(page.hasMore, true);
    assert.deepEqual(new Set([page.items[0].id, s.listMemoryPage({ ...query,cursor:page.nextCursor }).items[0].id]), new Set([global.id,project.id]));
    s.updateMemory(global.id, { revokedAt: new Date().toISOString() });
    s.updateMemory(project.id, { expiresAt: "2000-01-01T00:00:00Z" });
    assert.deepEqual(markers().markers, []);
    s.updateMemory(global.id, { revokedAt: null });
    assert.equal(markers().markers[0].count, 1);
    s.createSession({ id: "other", title: "Other", provider: "test-provider", sessionKind: "assistantChat" });
    s.upsertTimelineItemProjection("other", { id: "same", text: "different", type: "userMessage" });
    assert.deepEqual(s.listActiveMemoryMarkers("other", ["same"]).markers, []);
    assert.equal(notifications.length, 6);
  } finally { await f.close(); }
});

test("history links only a quoted source and never turns a candidate active", async () => {
  const f = await fixture(), s = f.store;
  try {
    const event = userEvent(s,"old","Use Chinese across projects.");
    const data = { ownerType:"global",ownerId:"user:local",kind:"preference",content:"Use Chinese.",
      sourceType:"extracted",sourceSessionId:"session:a",sourceEventSeqs:[event.sequence],
      structuredJson:{ extraction:{ role:"user",evidence:"Use Chinese",eventId:"old" } } };
    const good = s.createMemory({...data,trustLevel:"trusted"});
    const candidate = s.createMemory({...data,promotionStatus:"candidate"});
    s.createMemory({...data, structuredJson:{ extraction:{ role:"user",evidence:"invented" } },trustLevel:"trusted"});
    s.createMemory({...data, structuredJson:{ extraction:{ role:"assistant",evidence:"Use Chinese" } },trustLevel:"trusted"});
    s.runInTransaction(() => s.backfillMemorySourcePage());
    assert.deepEqual(s.listMemoryPage({sourceSessionId:"session:a",sourceItemId:"old"}).items.map(m=>m.id),[good.id]);
    assert.equal(s.getMemory(candidate.id).promotion_status,"candidate");
    assert.equal(s.listSourceItemsForMemories([candidate.id]).length,1);
    assert.equal(s.backfillMemorySourcePage(),null);
    assert.equal(s.selectOne("SELECT COUNT(*) AS n FROM memory_message_sources").n,2);
  } finally { await f.close(); }
});

test("new live rules are processed before the old interval and later events survive finish", async () => {
  const f = await fixture(), s = f.store;
  try {
    const old = userEvent(s,"old","Old instruction.");
    s.enqueueMemoryExtraction("session:a", "turn_threshold");
    const live = userEvent(s,"live","New instruction.");
    s.enqueueCommittedMemoryMessage("session:a", live.sequence);
    let job = s.listMemoryExtractionJobs()[0];
    assert.deepEqual([job.reason,job.history_after_sequence,job.history_through_sequence,s.getMemoryExtractionProgress("session:a")],
      ["message_committed",0,old.sequence,old.sequence]);
    s.setMemoryExtractionProgress("session:a",live.sequence);
    s.finishMemoryExtractionJob("session:a",{processedThrough:live.sequence,expectedUpdatedAt:job.updated_at});
    job = s.nextMemoryExtractionJob();
    assert.equal(job.reason,"history");
    s.advanceMemoryExtractionHistory("session:a",old.sequence);
    const newer = userEvent(s,"newer","One more.");
    s.enqueueCommittedMemoryMessage("session:a",newer.sequence);
    s.finishMemoryExtractionJob("session:a",{processedThrough:live.sequence,expectedUpdatedAt:job.updated_at});
    job=s.listMemoryExtractionJobs()[0];
    assert.equal(job.reason,"message_committed");
    assert.equal(job.state,"queued");
    assert.equal(job.history_through_sequence,null);
  } finally { await f.close(); }
});

test("the extraction window excludes channel messages, provider echoes, withdrawn inputs and commentary", async () => {
  const f=await fixture(), s=f.store;
  try {
    userEvent(s,"direct","A direct rule.");
    userEvent(s,"withdraw","Never retain.");
    s.db.run("UPDATE session_items SET raw_metadata_json=? WHERE session_id=? AND id=?", [JSON.stringify({withdrawnMessage:{}}),"session:a","withdraw"]);
    for(const [id,type,sourceType,role] of [["channel","SessionUserMessageCreated","sessionChannel",null],
      ["echo","user.message.accepted","provider",null],["progress","assistant.message.completed","provider","commentary"],
      ["final","assistant.message.completed","provider","final_answer"]]){
      s.upsertTimelineItemProjection("session:a",{id,type:role?"agentMessage":"userMessage",text:id,presentationRole:role});
      s.appendSessionEvent({eventId:id,sessionId:"session:a",type,source:{type:sourceType},payload:{itemId:id}});
    }
    const page = await s.getBackgroundReadPool().readMemoryMessageWindow({sessionId:"session:a"});
    assert.deepEqual(page.events.map(e=>e.memorySource.itemId),["direct","final"]);
  } finally { await f.close(); }
});
