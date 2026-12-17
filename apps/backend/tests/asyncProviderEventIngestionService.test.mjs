import assert from "node:assert/strict";
import test from "node:test";
import { AsyncProviderEventIngestionService } from "../src/application/asyncProviderEventIngestionService.mjs";

test("a final answer survives three minutes of writer restarts and publishes once", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const event = { type: "assistant.message.completed", turnId: "turn", itemId: "answer" };
  let writes = 0, published = 0;
  const service = new AsyncProviderEventIngestionService({
    store: { ingestProviderEvent(input) {
      assert.equal(input, event);
      if (++writes === 1) throw Object.assign(new Error("rollback"), {code: "STORE_WRITE_NOT_COMMITTED"});
      if (elapsed < 180_000) throw Object.assign(new Error("restart"), {
        code: writes === 2 ? "STORE_WORKER_STARTUP_TIMEOUT" : "STORE_WORKER_UNAVAILABLE", outcome: "not_submitted"
      });
      return {status: "applied", event};
    } }, onCommitted: () => { published++; }
  });
  const pending = service.ingest(event);
  while (elapsed < 190_000) {
    elapsed += 1000;
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal((await pending).status, "applied");
  assert.ok(writes > 3 && writes < 40);
  assert.equal(published, 1);
});

test("critical events still require explicit evidence of a safe local retry", async () => {
  for (const details of [{committed: true}, {outcome: "unknown"}, {retryable: false}, {code: "STORE_WORKER_UNAVAILABLE"}]) {
    const error = Object.assign(new Error("undecided"), {code: "STORE_WRITE_NOT_COMMITTED"}, details);
    let writes = 0;
    const service = new AsyncProviderEventIngestionService({
      store: {ingestProviderEvent() { writes++; throw error; }}, onCommitted: assert.fail
    });
    await assert.rejects(service.ingest({ type: "turn.completed" }), error);
    assert.equal(writes, 1);
  }
});

test("a busy write retries once, never after commit or when retry was ruled out", async () => {
  for (const [details, attempts] of [[{}, 2], [{committed: true}, 1], [{retryable: false}, 1], [{outcome: "unknown"}, 1]]) {
    const error = Object.assign(new Error("busy"), {storageBusy: true, ...details});
    let writes = 0;
    const service = new AsyncProviderEventIngestionService({
      store: {ingestProviderEvent() { writes++; throw error; }}, onCommitted: assert.fail
    });
    await assert.rejects(service.ingest({}), error);
    assert.equal(writes, attempts);
  }
});

test("only an explicit pre-submission queue timeout can retry the same event", async () => {
  const input = {providerEventId: "event"};
  for (const outcome of ["not_submitted", "unknown"]) {
    let writes = 0;
    const service = new AsyncProviderEventIngestionService({store: {ingestProviderEvent(event) {
      assert.equal(event, input);
      if (++writes === 1) throw Object.assign(new Error("queue timeout"), {code: "STORE_QUEUE_TIMEOUT", outcome});
      return {status: "applied"};
    }}});
    if (outcome === "unknown") await assert.rejects(service.ingest(input), {outcome});
    else assert.equal((await service.ingest(input)).status, "applied");
    assert.equal(writes, outcome === "unknown" ? 1 : 2);
  }
});

test("publication and observation failures never relabel an already-committed Provider event", async () => {
  let writes = 0;
  const receipt = { status: "applied", event: { type: "turn.completed" }, outbox: [], session: { id: "s" } };
  const service = new AsyncProviderEventIngestionService({
    store: { ingestProviderEvent: async () => { writes++; return receipt; } },
    onCommitted: async () => { throw new Error("SSE consumer failed"); },
    observe: async () => { throw new Error("diagnostic unavailable"); }, logger: { warn() {} }
  });
  const result = await service.ingest({});
  assert.equal(result.status, "applied");
  assert.equal(result.publicationDeferred, true);
  assert.equal(result.observabilityError.code, "TURN_OBSERVABILITY_FAILED");
  assert.equal(writes, 1);
});

test("a writer timeout preserves unknown outcome and cannot publish or auto-retry", async () => {
  let writes = 0;
  const service = new AsyncProviderEventIngestionService({
    store: { ingestProviderEvent: async () => { writes++; throw Object.assign(new Error("unknown"), { outcome: "unknown" }); } },
    onCommitted: () => assert.fail("unacknowledged commit must be recovered via its outbox"),
    observe: () => assert.fail("no committed receipt")
  });
  await assert.rejects(service.ingest({}), { outcome: "unknown" });
  assert.equal(writes, 1);
});
