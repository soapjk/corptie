import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ClaudeAgentManager } from "../src/adapters/claudeAgentManager.mjs";
import { buildToolChoice } from "../src/adapters/claudeChoiceProtocol.mjs";
import { mapServerRequestToItem } from "../src/adapters/codexApprovalProtocol.mjs";
import { claudeAssistantContentItems } from "../src/adapters/claudeMessageProjection.mjs";
import { mapThreadItem } from "../src/adapters/codexThreadProjection.mjs";
import { ProviderEventProjector } from "../src/application/providerEventProjector.mjs";
import { publicTurnFailureMessage } from "../src/domain/providerFailureText.mjs";
import { isDecisionItemType, normalizeTimelineItemType, timelineItem, timelineItemTitle, TIMELINE_ITEM_TYPES, isTimelineItemType } from "../src/domain/timelineItemContract.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

const binding = {
  sessionId: "session:one",
  bindingId: "binding:current",
  providerId: "provider:test",
  providerSessionId: "thread:current",
  logicalSessionId: "logical:one",
  routingVersion: 2,
  isCurrentRoute: true
};

function event(type, overrides = {}) {
  return {
    providerId: binding.providerId,
    providerSessionId: binding.providerSessionId,
    bindingId: binding.bindingId,
    logicalSessionId: binding.logicalSessionId,
    routingVersion: binding.routingVersion,
    providerEventId: `event:${type}`,
    providerSequence: null,
    turnId: "turn:one",
    itemId: null,
    type,
    occurredAt: "2026-11-22T10:00:00.000Z",
    receivedAt: "2026-11-22T10:00:00.010Z",
    payload: {},
    ...overrides
  };
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-timeline-unification-"));
  const store = new CorptieStore({ dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json") });
  await store.initialize();
  store.createAgent({ id: "agent:one", name: "Agent", role: "independentContributor" });
  store.upsertSession({
    id: "session:one", title: "Unification", agent: "Agent",
    provider: "provider:test", status: "complete", summary: "before"
  });
  return { directory, store, projector: new ProviderEventProjector({ store }) };
}

test("equivalent Claude and Codex operations render through one contract", () => {
  const claude = claudeAssistantContentItems({ content: [
    { type: "tool_use", id: "claude:bash", name: "Bash", input: { command: "pwd" } },
    { type: "tool_use", id: "claude:edit", name: "Edit", input: { file_path: "/tmp/a.ts" } },
    { type: "tool_use", id: "claude:search", name: "WebSearch", input: { query: "corptie" } }
  ] });
  const codex = [
    mapThreadItem({ id: "turn", status: "inProgress" },
      { id: "codex:bash", type: "commandExecution", command: "pwd", status: "inProgress" }),
    mapThreadItem({ id: "turn", status: "inProgress" },
      { id: "codex:edit", type: "fileChange", changes: [{ path: "/tmp/a.ts", kind: "update" }], status: "inProgress" }),
    mapThreadItem({ id: "turn", status: "inProgress" },
      { id: "codex:search", type: "webSearch", query: "corptie", status: "inProgress" })
  ];

  // Same operation, same message type, same text — regardless of Provider.
  assert.deepEqual(claude.map((item) => item.type), codex.map((item) => item.type));
  assert.deepEqual(claude.map((item) => item.text), codex.map((item) => item.text));
  // Titles come from the shared table; only the native tool name is data.
  assert.equal(claude[0].title, timelineItemTitle("commandExecution", { tool: { name: "Bash" } }));
  assert.equal(codex[0].title, timelineItemTitle("commandExecution", {}));
  for (const item of [...claude, ...codex]) assert.ok(isTimelineItemType(item.type), item.type);
});

test("every exposed item type is covered by the shared vocabulary", () => {
  for (const type of ["commandExecution", "fileChange", "mcpToolCall", "webSearch", "reasoning", "agentMessage"]) {
    assert.ok(TIMELINE_ITEM_TYPES.includes(type), type);
    assert.ok(timelineItemTitle(type, {}).length > 0, type);
  }
});

test("interrupting a Claude Turn writes no timeline item; the Turn state carries the stop", async () => {
  const manager = new ClaudeAgentManager();
  manager.start({ id: "claude-unified-interrupt", cwd: "/tmp", prompt: "" });
  const session = manager.get("claude-unified-interrupt");
  session.status = "running";
  session.turnState = "running";
  session.query = { interrupt: async () => {}, close: async () => {} };
  session.queryTask = Promise.resolve();
  const before = session.items.length;

  const summary = await manager.interrupt("claude-unified-interrupt");

  assert.equal(session.items.length, before);
  assert.equal(summary.status, "complete");
});

test("one stop notice per Turn for every Provider, and repeated stops keep one card", async () => {
  for (const providerId of ["codex-app-server", "claude-agent-sdk", "openclacky"]) {
    const { directory, store, projector } = await fixture();
    try {
      const route = { ...binding, providerId };
      projector.project({ binding: route, event: event("turn.started", { providerId }) });
      for (let stop = 1; stop <= 3; stop++) {
        projector.project({ binding: route, event: event("turn.cancelled", {
          providerId, providerEventId: `event:cancel:${stop}`, occurredAt: `2026-11-22T10:00:0${stop}.000Z`
        }) });
      }
      const stops = store.getItems(binding.sessionId).filter((item) => item.id.startsWith("turn-cancelled:"));
      assert.equal(stops.length, 1, providerId);
      assert.equal(stops[0].type, "system");
      assert.equal(stops[0].title, "已停止");
      assert.equal(stops[0].text, "本轮执行已停止。");
      assert.equal(stops[0].turnStatus, "cancelled");
      assert.equal(store.getSession(binding.sessionId).status, "cancelled");
    } finally {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("a stop already reported by the retry card does not add a second notice", async () => {
  const { directory, store, projector } = await fixture();
  try {
    projector.project({ binding, event: event("turn.started") });
    projector.project({ binding, event: event("provider.error", {
      payload: { willRetry: true, failureScope: "turn", error: { message: "Reconnecting... 1/5" } }
    }) });
    projector.project({ binding, event: event("turn.cancelled") });
    const [retry] = store.getItems(binding.sessionId).filter((item) => item.id.startsWith("connection-status:"));
    assert.equal(retry.title, "模型连接等待已停止");
    assert.equal(retry.text, "本轮执行已停止。");
    assert.equal(store.getItems(binding.sessionId).filter((item) => item.id.startsWith("turn-cancelled:")).length, 0);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a terminal envelope that carries its own notice is not duplicated by the projector", async () => {
  const { directory, store, projector } = await fixture();
  try {
    projector.project({ binding, event: event("turn.started") });
    projector.project({ binding, event: event("turn.failed", {
      payload: {
        error: { code: "PROVIDER_STREAM_IDLE_TIMEOUT", message: "private diagnostics" },
        items: [{ id: "watchdog-notice", turnId: "turn:one", type: "warning", title: "模型流中断",
          text: "执行结果暂时无法确认", status: "failed" }]
      }
    }) });
    const rows = store.getItems(binding.sessionId);
    assert.equal(rows.filter((item) => item.id.startsWith("turn-failure:")).length, 0);
    assert.ok(rows.some((item) => item.id === "watchdog-notice"));
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a late stop cannot relabel a Turn that already failed", async () => {
  const { directory, store, projector } = await fixture();
  try {
    projector.project({ binding, event: event("turn.started") });
    projector.project({ binding, event: event("turn.failed", {
      payload: { error: { code: "NETWORK_ERROR", message: "connection refused" } }
    }) });
    projector.project({ binding, event: event("turn.cancelled", { providerEventId: "event:late-cancel" }) });
    const rows = store.getItems(binding.sessionId);
    assert.equal(rows.filter((item) => item.id.startsWith("turn-failure:")).length, 1);
    assert.equal(rows.filter((item) => item.id.startsWith("turn-cancelled:")).length, 0);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a late failure cannot relabel a stopped Turn with a second notice", async () => {
  const { directory, store, projector } = await fixture();
  try {
    projector.project({ binding, event: event("turn.started") });
    projector.project({ binding, event: event("turn.cancelled") });
    projector.project({ binding, event: event("turn.failed", {
      payload: { error: { code: "NETWORK_ERROR", message: "connection refused" } }
    }) });
    const rows = store.getItems(binding.sessionId);
    assert.equal(rows.filter((item) => item.id.startsWith("turn-cancelled:")).length, 1);
    assert.equal(rows.filter((item) => item.id.startsWith("turn-failure:")).length, 0);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("failure text is classified once for every Provider", () => {
  assert.match(publicTurnFailureMessage({
    message: "Prompt is too long · automatic compaction failed: API Error: 502 All target providers failed"
  }), /上下文过长/);
  assert.match(publicTurnFailureMessage({
    message: "WorkBuddy rejected model 'deepseek-v4.1-flash': 额度已用尽"
  }), /额度已用尽/);
  assert.match(publicTurnFailureMessage({ message: "All target providers failed" }), /上游服务均请求失败/);
  assert.match(publicTurnFailureMessage({ code: "PROVIDER_STREAM_ENDED_INCOMPLETE" }), /流式连接/);
  assert.equal(publicTurnFailureMessage({ message: "something internal happened" }),
    "本次模型执行失败。请检查 Provider 状态后重试。");
});

test("rendering depends on the message type alone, never on where it came from", () => {
  // Same canonical payload, two Providers. The contract is the only formatter,
  // so the output must be byte-identical.
  const canonical = { command: "pnpm test", output: "ok" };
  const fromCodex = timelineItem({ type: "commandExecution", canonical });
  const fromClaude = timelineItem({ type: "commandExecution", canonical });
  assert.deepEqual(fromCodex, fromClaude);
  assert.equal(fromCodex.type, "commandExecution");

  // A Provider-exclusive type still renders through the same table.
  const compaction = timelineItem({ type: "contextCompaction", canonical: {} });
  assert.equal(compaction.title, "上下文压缩");
  const summary = timelineItem({ type: "executionSummary", canonical: { text: "read 3 files" } });
  assert.equal(summary.title, "执行摘要");
  assert.equal(summary.text, "read 3 files");
  const auth = timelineItem({ type: "authStatus", status: "failed", canonical: {} });
  assert.equal(auth.title, "认证状态");
  assert.match(auth.text, /认证失败/);
});

test("an unregistered message type is reported instead of silently degraded", () => {
  const warnings = [];
  const original = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    const item = timelineItem({ type: "providerNativeOddity", canonical: { text: "raw" } });
    assert.equal(item.unregisteredTimelineType, true);
    assert.equal(item.type, "providerNativeOddity");
    assert.equal(item.text, "raw");
    timelineItem({ type: "providerNativeOddity", canonical: {} });
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 1, "each unknown type warns exactly once per process");
  assert.match(warnings[0], /providerNativeOddity/);
});

test("a decision request is one message type for every Provider", () => {
  const codexApproval = mapServerRequestToItem("thread", {
    method: "item/approval/request",
    requestId: "r1",
    params: { command: "rm -rf build", cwd: "/tmp/repo", reason: "cleanup" }
  });
  const claudeApproval = buildToolChoice("Bash", { command: "rm -rf build" }, { toolUseID: "t1" });
  const claudeQuestion = buildToolChoice("AskUserQuestion", {
    questions: [{ question: "Which one?", options: [{ label: "A" }, { label: "B" }] }]
  });

  // Same type, same title, same body shape — Provider identity is gone by the
  // time the message reaches the timeline.
  assert.equal(codexApproval.type, "choice");
  assert.equal(claudeApproval.type, "choice");
  assert.equal(claudeQuestion.type, "choice");
  assert.equal(codexApproval.title, "权限请求");
  assert.equal(claudeApproval.title, "权限请求");
  // The two decision shapes differ by what the user is being asked, not by who
  // asked: permission requests are "approval", questions are "question".
  assert.equal(claudeQuestion.title, "需要选择");
  assert.match(codexApproval.text, /rm -rf build/);
  assert.match(claudeApproval.text, /Bash/);
  for (const item of [codexApproval, claudeApproval, claudeQuestion]) {
    assert.doesNotMatch(item.title, /Codex|Claude/);
    assert.doesNotMatch(item.text, /Codex wants|Claude Code/);
    assert.equal(isTimelineItemType(item.type), true);
  }
});

test("the retired approval type survives only as a read alias", () => {
  assert.equal(TIMELINE_ITEM_TYPES.includes("approval"), false);
  assert.equal(normalizeTimelineItemType("approval"), "choice");
  assert.equal(normalizeTimelineItemType("choice"), "choice");
  assert.equal(isDecisionItemType("approval"), true);
  // A legacy row rendered through the contract comes out as a choice card.
  const legacy = timelineItem({ type: "approval", status: "pending", canonical: { command: "ls" } });
  assert.equal(legacy.type, "choice");
  assert.equal(legacy.title, "权限请求");
});

test("adapters never author presentation copy", async () => {
  const directory = new URL("../src/adapters/", import.meta.url);
  const entries = await readdir(directory);
  const forbidden = [
    "Codex approval",
    "Claude needs input",
    "Claude tool approval",
    "Turn failed",
    "Turn completed",
    "wants approval"
  ];
  for (const entry of entries.filter((name) => name.endsWith(".mjs"))) {
    const source = await readFile(new URL(entry, directory), "utf8");
    // Comments may discuss Provider names; only executable copy is a violation.
    const code = source.split("\n")
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join("\n");
    for (const phrase of forbidden) {
      assert.equal(code.includes(phrase), false, `${entry} must not contain "${phrase}"`);
    }
  }
});
