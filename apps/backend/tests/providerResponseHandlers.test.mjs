import assert from "node:assert/strict";
import test from "node:test";
import { createProviderResponseHandlers } from "../src/application/providerResponseHandlers.mjs";

function fixture() {
  const calls = [];
  let timestamp = "2026-01-01T00:00:00Z";
  const turn = { execution_status: "running" };
  let applied = true;
  const service = { interrupt: async (...args) => calls.push(["interrupt", ...args]) };
  const handlers = createProviderResponseHandlers({
    store: {
      readProviderTurnContext: async () => ({ isCurrent: ["running", "blocked"].includes(turn.execution_status), turn,
        logicalRoute: { logicalSessionId: "logical" }, session: { id: "session", external: { currentModel: "model" } } })
    },
    providerEventIngestion: {
      ingestObservation: async (_, event) => {
        calls.push(["ingest", event]);
        return { status: applied ? "applied" : "ignored", event, projection: { session: { id: "session" } }, logicalRoute: { logicalSessionId: "logical" }, session: { id: "session", external: { currentModel: "model" } } };
      }
    },
    sessionApplicationService: service,
    handleCommittedProviderTerminalLifecycle: (result) => calls.push(["terminal", result]),
    now: () => timestamp
  });
  const entry = {
    providerId: "test-provider", providerSessionId: "native", bindingId: "binding",
    logicalSessionId: "logical", sessionId: "session", routingVersion: 2, turnId: "turn"
  };
  return { calls, handlers, entry, turn, service, ignore: () => { applied = false; },
    setTime: value => { timestamp = value; } };
}

test("first-output and repeated idle warnings cannot reuse an event ID with different content", async () => {
  const f = fixture();
  await f.handlers.handleProviderResponseDelayed(f.entry);
  await f.handlers.handleProviderResponseDelayed({ ...f.entry, warningKind: "stream_idle" });
  f.setTime("2026-01-01T00:05:00Z");
  await f.handlers.handleProviderResponseDelayed({ ...f.entry, warningKind: "stream_idle" });
  const events = f.calls.map(([, event]) => event);
  assert.equal(new Set(events.map(event => event.providerEventId)).size, 3);
  assert.notEqual(events[0].payload.error.message, events[1].payload.error.message);
  assert.notEqual(events[1].occurredAt, events[2].occurredAt);
  assert.ok(events.every(event => event.turnId === f.entry.turnId && event.payload.willRetry));
});

test("delay warning is a retryable provider event and does not interrupt execution", async () => {
  const f = fixture();
  await f.handlers.handleProviderResponseDelayed(f.entry);
  assert.equal(f.calls.length, 1);
  const event = f.calls[0][1];
  assert.equal(event.type, "provider.error");
  assert.equal(event.payload.error.code, "PROVIDER_RESPONSE_DELAYED");
  assert.equal(event.payload.willRetry, true);
  assert.equal(event.routingVersion, 2);
});

test("unknown status exposes query failures or unsupported capability without conflicting event IDs", async () => {
  const f = fixture();
  for (const probeReasonCode of [undefined, "PROBE_TIMEOUT", "PROBE_UNSUPPORTED"]) {
    await f.handlers.handleProviderResponseDelayed({ ...f.entry, warningKind: "execution_unknown", probeReasonCode });
  }
  const events = f.calls.map(([, event]) => event);
  assert.equal(new Set(events.map(event => event.providerEventId)).size, 3);
  assert.match(events[1].payload.error.message, /PROBE_TIMEOUT/);
  assert.match(events[2].payload.error.message, /不支持查询执行状态/);
  assert.ok(events.every(event => event.type === "provider.error" && event.payload.willRetry));
});

test("stream-idle warning explains that execution continues without reliable heartbeats", async () => {
  const f = fixture();
  await f.handlers.handleProviderResponseDelayed({ ...f.entry, warningKind: "stream_idle" });
  const event = f.calls[0][1];
  assert.equal(event.payload.error.code, "PROVIDER_RESPONSE_DELAYED");
  assert.match(event.payload.error.message, /无法确认模型是否仍在执行/);
  assert.equal(event.payload.willRetry, true);
});

test("a native recovery warning leaves the turn interruptible without issuing an interrupt", async () => {
  const f = fixture();
  await f.handlers.handleProviderResponseDelayed({ ...f.entry, warningKind: "connection_retry" });
  assert.deepEqual(f.calls.map(([name]) => name), ["ingest"]);
  const event = f.calls[0][1];
  assert.equal(event.type, "provider.error");
  assert.equal(event.payload.willRetry, true);
  assert.match(event.payload.error.message, /重连结果.*手动停止/);
});

test("retry timeout reports a model-network failure instead of generic stream silence", async () => {
  const f = fixture();
  await f.handlers.handleProviderResponseTimeout({
    ...f.entry,
    timeoutKind: "provider_retry",
    lastFailureAt: "2026-01-01T00:00:01Z",
    lastProviderError: { code: "PROVIDER_REQUEST_RETRY", message: "connection refused", retryable: true }
  });
  const event = f.calls[0][1];
  assert.equal(event.payload.error.code, "PROVIDER_RETRY_TIMEOUT");
  assert.equal(event.payload.items[0].title, "模型连接失败");
  assert.match(event.payload.items[0].text, /检查模型网络/);
  assert.match(event.payload.items[0].text, /connection refused/);
});

test("first-output silence cannot persist a failed item or interrupt execution", async () => {
  const f = fixture();
  await f.handlers.handleProviderResponseTimeout(f.entry);
  assert.deepEqual(f.calls.map(([name]) => name), ["ingest"]);
  const event = f.calls[0][1];
  assert.equal(event.type, "provider.error");
  assert.match(event.payload.error.message, /暂时无法确认模型执行状态/);
});

test("retry timeout persists a visible failure before terminal handling and interruption", async () => {
  const f = fixture();
  await f.handlers.handleProviderResponseTimeout({ ...f.entry, timeoutKind: "provider_retry" });
  assert.deepEqual(f.calls.map(([name]) => name), ["ingest", "terminal", "interrupt"]);
  const event = f.calls[0][1];
  assert.equal(event.type, "turn.failed");
  assert.equal(event.payload.items[0].status, "failed");
  assert.equal(f.calls[2][2].summary.external.activeTurnId, "turn");
  assert.equal(f.calls[2][2].summary.external.currentModel, "model");
});

test("timeout after Provider activity reports a stream idle failure", async () => {
  const f = fixture();
  await f.handlers.handleProviderResponseTimeout({
    ...f.entry,
    timeoutKind: "inactivity",
    lastActivityAt: "2026-01-01T00:00:01Z"
  });
  const event = f.calls[0][1];
  assert.equal(event.payload.error.code, "PROVIDER_STREAM_IDLE_TIMEOUT");
  assert.equal(event.payload.items[0].title, "模型流中断");
});

test("settled turns and unapplied timeout events cannot trigger interruption", async () => {
  const f = fixture();
  f.turn.execution_status = "completed";
  await f.handlers.handleProviderResponseDelayed(f.entry);
  await f.handlers.handleProviderResponseTimeout({ ...f.entry, timeoutKind: "provider_retry" });
  assert.deepEqual(f.calls, []);
  f.turn.execution_status = "running";
  f.ignore();
  await f.handlers.handleProviderResponseTimeout({ ...f.entry, timeoutKind: "provider_retry" });
  assert.deepEqual(f.calls.map(([name]) => name), ["ingest"]);
});

test("provider interruption failure does not undo or reject the recorded timeout", async () => {
  const f = fixture();
  f.service.interrupt = async () => { throw new Error("offline"); };
  await f.handlers.handleProviderResponseTimeout({ ...f.entry, timeoutKind: "provider_retry" });
  assert.deepEqual(f.calls.map(([name]) => name), ["ingest", "terminal"]);
});
