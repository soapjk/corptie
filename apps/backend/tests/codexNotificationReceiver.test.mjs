import assert from "node:assert/strict";
import test from "node:test";
import { createCodexNotificationReceiver } from "../src/adapters/codexNotificationReceiver.mjs";

test("terminal ingestion retains the native item snapshot while the next turn advances", async () => {
  let finishRead;
  const context = { binding: { bindingId: "binding", providerId: "codex-app-server", providerSessionId: "native",
    logicalSessionId: "logical", routingVersion: 1 }, logicalRoute: { logicalSessionId: "logical", legacySessionId: "session" },
    session: { id: "session", status: "running" } };
  let liveItems = [{ id: "answer:old", type: "agentMessage", text: "answer before DB wait", turnId: "turn:old", presentationRole: "final_answer", status: "completed" }];
  const events = [];
  const receiver = createCodexNotificationReceiver({
    store: { readProviderIngressContext: () => new Promise(resolve => { finishRead = () => resolve(context); }),
      markProviderIngressDegraded: () => assert.fail("valid event cannot degrade ingress") },
    codexRuntime: { liveItemsForThread: () => liveItems },
    sessionStateDiagnostics: { record() {} }, agentProviderRegistry: { supports: () => true },
    providerEventIngestion: { ingest: async event => { events.push(event); return { status: "applied", event,
      projection: { session: context.session }, session: context.session, logicalRoute: context.logicalRoute }; } },
    now: () => "2026-11-21T00:00:00Z", scheduleCodexChoiceParseForText() {}, handleCommittedProviderTerminalLifecycle() {}
  });
  const pending = receiver.handleCodexAppServerNotificationSafely({ method: "turn/completed",
    params: { threadId: "native", turn: { id: "turn:old", status: "completed" } } });
  await new Promise(resolve => setImmediate(resolve));
  liveItems[0].text = "cache mutated";
  liveItems = [{ id: "answer:new", type: "agentMessage", text: "next turn", turnId: "turn:new" }];
  finishRead();
  await pending;
  assert.equal(events.length, 1);
  assert.ok(events[0].payload.items.some(item => item.text === "answer before DB wait"));
  assert.ok(events[0].payload.items.every(item => item.id !== "answer:new"));
  await receiver.close();
});
