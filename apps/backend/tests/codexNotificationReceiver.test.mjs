import assert from "node:assert/strict";
import test from "node:test";
import { createCodexNotificationReceiver } from "../src/adapters/codexNotificationReceiver.mjs";

test("a terminal snapshot restores a missing answer across a reader outage without replaying stored answers", async () => {
  const binding = { bindingId: "binding", providerId: "codex-app-server", providerSessionId: "native",
    logicalSessionId: "logical", routingVersion: 1 };
  const answer = { id: "lost", type: "agentMessage", turnId: "one", presentationRole: "final_answer",
    text: "完整正文", status: "completed" };
  const cache = [answer, { ...answer, id: "saved" }, { ...answer, id: "foreign", turnId: "two" },
    { ...answer, id: "progress", presentationRole: "commentary" }, { ...answer, id: "blank", text: " " }];
  const events = [];
  let reads = 0;
  const receiver = createCodexNotificationReceiver({
    store: { readProviderIngressContext: async () => {
      if (++reads === 1) throw Object.assign(new Error("worker busy"), { code: "STORE_READ_TIMEOUT" });
      return { binding, logicalRoute: { legacySessionId: "session" }, session: { id: "session" },
        missingFinalItems: [], completedFinalItemIds: ["saved"] };
    } },
    codexRuntime: { liveItemsForThread: () => cache },
    sessionStateDiagnostics: { record() {} }, agentProviderRegistry: { supports: () => true },
    providerEventIngestion: { ingest: async event => { events.push(event); return { status: "applied", event }; } },
    now: () => "2026-12-17T08:05:12Z"
  });
  const done = receiver.handleCodexAppServerNotificationSafely({ method: "turn/completed",
    params: { threadId: "native", turn: { id: "one", status: "completed" } } });
  cache.length = 0;
  answer.text = "next turn";
  await done;
  assert.deepEqual(events.map(event => event.type), ["assistant.message.completed", "turn.completed"]);
  assert.equal(events[0].payload.item.text, "完整正文");
  assert.equal(events[0].payload.item.createdAt, "2026-12-17T08:05:12Z");
  assert.equal(events[1].payload.items, undefined);
  assert.equal(events[1].payload.item, null);
  cache.push(answer);
  await receiver.handleCodexAppServerNotificationSafely({ method: "turn/completed",
    params: { threadId: "native", turn: { id: "one", status: "interrupted" } } });
  assert.deepEqual(events.slice(2).map(event => event.type), ["turn.cancelled"]);
  await receiver.close();
});

test("terminal ingestion never embeds items and choice parsing reads the final answer from the store", async () => {
  const context = { binding: { bindingId: "binding", providerId: "codex-app-server", providerSessionId: "native",
    logicalSessionId: "logical", routingVersion: 1 }, logicalRoute: { logicalSessionId: "logical", legacySessionId: "session" },
    session: { id: "session", status: "running" } };
  // Live cache mutates to the next turn while the DB read is pending. The
  // terminal envelope must not snapshot any of it; choice parsing must use
  // the final answer persisted for this exact turn instead.
  let liveItems = [{ id: "answer:old", type: "agentMessage", text: "cache mutated", turnId: "turn:old", presentationRole: "final_answer", status: "completed" }];
  const storedItems = [{ id: "answer:old", type: "agentMessage", text: "durable final answer", turnId: "turn:old", presentationRole: "final_answer", status: "completed" }];
  const events = [];
  const choiceTexts = [];
  const settled = [];
  let rejectRead = false;
  const receiver = createCodexNotificationReceiver({
    store: {
      readProviderIngressContext: async () => context,
      getItemsForTurn: async (sessionId, turnId) => {
        assert.equal(sessionId, "session");
        if (rejectRead) throw new Error("read unavailable");
        assert.equal(turnId, "turn:old");
        return storedItems;
      },
      markProviderIngressDegraded: () => assert.fail("valid event cannot degrade ingress")
    },
    codexRuntime: { liveItemsForThread: () => liveItems },
    sessionStateDiagnostics: { record() {} }, agentProviderRegistry: { supports: () => true },
    providerEventIngestion: { ingest: async event => { events.push(event); return { status: "applied", event,
      projection: { session: context.session }, session: context.session, logicalRoute: context.logicalRoute }; } },
    now: () => "2026-11-21T00:00:00Z",
    scheduleCodexChoiceParseForText: (threadId, text, sessionId) => choiceTexts.push(text),
    handleCommittedProviderTerminalLifecycle({event}) { settled.push(event.turnId); }
  });
  liveItems = [{ id: "answer:new", type: "agentMessage", text: "next turn", turnId: "turn:new" }];
  await receiver.handleCodexAppServerNotificationSafely({ method: "turn/completed",
    params: { threadId: "native", turn: { id: "turn:old", status: "completed" } } });
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.items, undefined);
  assert.deepEqual(choiceTexts, ["durable final answer"]);
  assert.deepEqual(settled, ["turn:old"]);
  rejectRead = true;
  await receiver.handleCodexAppServerNotificationSafely({ method: "turn/completed",
    params: { threadId: "native", turn: { id: "turn:next", status: "completed" } } });
  assert.deepEqual(settled, ["turn:old", "turn:next"]);
  assert.deepEqual(choiceTexts, ["durable final answer"]);
  await receiver.close();
});

test("stream bursts bypass persistence and final answers retain native text under saturation", async () => {
  let reads = 0;
  const events = [];
  const receiver = createCodexNotificationReceiver({
    store: { readProviderIngressContext: async (_, thread) => {
      reads++;
      return { session: { id: thread }, logicalRoute: { legacySessionId: thread },
        binding: { bindingId: thread, providerSessionId: thread, providerId: "codex-app-server", routingVersion: 1 } };
    } },
    codexRuntime: {
      liveItemForThread: (_, id) => ({ id, type: "agentMessage", text: "", presentationRole: "final_answer" }),
      liveItemsForThread: () => []
    },
    sessionStateDiagnostics: { record() {} }, agentProviderRegistry: { supports: () => true },
    providerEventIngestion: { ingest: async event => { events.push(event); return { status: "applied", event }; } },
    now: () => new Date().toISOString()
  });
  const send = (threadId, method, params = {}) => receiver.handleCodexAppServerNotificationSafely({
    method, params: { threadId, turnId: "turn", ...params }
  });
  await Promise.all(Array.from({ length: 1024 }, () => send("one", "item/agentMessage/delta", { delta: "text" })));
  assert.equal(reads, 0);
  const pending = Array.from({ length: 256 }, () => send("one", "thread/tokenUsage/updated"));
  for (const thread of ["one", "two"]) {
    pending.push(send(thread, "item/completed", { item: { id: thread, type: "agentMessage", phase: "final_answer", text: thread } }));
    pending.push(send(thread, "turn/completed", { turn: { id: "turn", status: "completed" } }));
  }
  await Promise.all(pending);
  for (const thread of ["one", "two"]) {
    const final = events.filter(e => e.providerSessionId === thread && e.type !== "usage.updated");
    assert.deepEqual(final.map(e => e.type), ["assistant.message.completed", "turn.completed"]);
    assert.equal(final[0].payload.item.text, thread);
  }
  await receiver.close();
});
