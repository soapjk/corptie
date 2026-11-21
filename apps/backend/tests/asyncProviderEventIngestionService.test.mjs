import assert from "node:assert/strict";
import test from "node:test";
import { AsyncProviderEventIngestionService } from "../src/application/asyncProviderEventIngestionService.mjs";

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
