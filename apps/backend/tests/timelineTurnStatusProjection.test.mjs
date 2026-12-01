import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProviderEventProjector } from "../src/application/providerEventProjector.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

const binding = {
  sessionId: "session:one",
  bindingId: "binding:one",
  providerId: "provider:test",
  providerSessionId: "thread:one",
  logicalSessionId: "logical:one",
  routingVersion: 1,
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
    occurredAt: "2026-08-26T10:00:00.000Z",
    receivedAt: "2026-08-26T10:00:00.010Z",
    payload: {},
    ...overrides
  };
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-turn-status-projection-"));
  const store = new CorptieStore({ dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json") });
  await store.initialize();
  store.createAgent({ id: "agent:one", name: "Agent", role: "independentContributor" });
  store.upsertSession({
    id: binding.sessionId, title: "Projection", agent: "Agent",
    provider: "provider:test", status: "complete", summary: "summary"
  });
  return { directory, store, projector: new ProviderEventProjector({ store }) };
}

const toolItem = (overrides = {}) => ({
  id: "step:bash", turnId: "turn:one", type: "commandExecution",
  title: "Bash", text: "git status", status: "running", turnStatus: "inProgress", ...overrides
});

test("a settled Turn overrides a stale active item status on every read path", async () => {
  const { directory, store, projector } = await fixture();
  try {
    projector.project({ binding, event: event("turn.started") });
    projector.project({ binding, event: event("tool.started", { payload: { item: toolItem() } }) });
    projector.project({ binding, event: event("turn.completed") });
    const session = store.getSession(binding.sessionId);
    assert.deepEqual(session.executionTurn, { turnId: "turn:one", bindingId: binding.bindingId,
      status: session.executionStatus, startedAt: "2026-08-26T10:00:00.000Z", endedAt: "2026-08-26T10:00:00.000Z" });
    // History written before settlement kept the item's active Turn snapshot.
    store.db.run("UPDATE session_items SET turn_status='running' WHERE session_id=? AND turn_id=?",
      [binding.sessionId, "turn:one"]);

    assert.equal(store.getItems(binding.sessionId).find((item) => item.id === "step:bash").turnStatus, "completed");
    assert.equal(store.getItemsForTurn(binding.sessionId, "turn:one")
      .find((item) => item.id === "step:bash").turnStatus, "completed");
    assert.equal(store.getSessionItem(binding.sessionId, "step:bash").turnStatus, "completed");
    assert.equal(store.getTimelineItemWindow(binding.sessionId, { anchorId: "step:bash" })
      .items.find((item) => item.id === "step:bash").turnStatus, "completed");
    // The stored snapshot stays untouched: settlement owns new writes, this
    // projection only keeps reads from contradicting the settled Session.
    assert.equal(store.getItemsForTurn(binding.sessionId, "turn:one").length, 1);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an active Turn still reports its items as active", async () => {
  const { directory, store, projector } = await fixture();
  try {
    projector.project({ binding, event: event("turn.started") });
    projector.project({ binding, event: event("tool.started", { payload: { item: toolItem() } }) });

    assert.equal(store.getItems(binding.sessionId).find((item) => item.id === "step:bash").turnStatus, "inProgress");
    assert.equal(store.getSessionTurn(binding.sessionId, binding.bindingId, "turn:one").execution_status, "running");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

function insertOrphanItem(store, overrides = {}) {
  const row = {
    id: "step:legacy", turnId: "turn:legacy", turnStatus: "inProgress",
    type: "commandExecution", title: "Bash", text: "npm test", ...overrides
  };
  store.db.run(
    `INSERT INTO session_items (id, session_id, turn_id, turn_status, type, title, text, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [row.id, binding.sessionId, row.turnId, row.turnStatus, row.type, row.title, row.text,
      "2026-08-26T09:00:00.000Z"]
  );
}

test("an interrupted Turn cannot settle later bound messages awaiting a Turn row", async t => {
  const { directory, store, projector } = await fixture();
  t.after(async () => { await store.close(); await rm(directory, { recursive: true, force: true }); });
  projector.project({ binding, event: event("turn.started") });
  projector.project({ binding, event: event("turn.cancelled") });
  for (const [id, turnId, type, status] of [
    ["second", "turn:two", "userMessage", "processing"],
    ["notice", "turn:two", "warning", "completed"],
    ["third", "delivery:three", "userMessage", "queued"]
  ]) {
    insertOrphanItem(store, { id, turnId, type });
    store.db.run("UPDATE session_items SET binding_id=?,status=? WHERE session_id=? AND id=?",
      [binding.bindingId, status, binding.sessionId, id]);
    const item = store.getSessionItem(binding.sessionId, id);
    assert.equal(item.turnStatus, "inProgress");
    assert.equal(item.status, status);
  }
  assert.equal(store.getSessionTurn(binding.sessionId, binding.bindingId, "turn:one").execution_status, "cancelled");
});

test("an item whose Turn was never recorded settles with its completed Session", async () => {
  const { directory, store } = await fixture();
  try {
    // Legacy thread backfill and forks copy items without their Turns, so this
    // row has no authority to contradict the Session it belongs to.
    insertOrphanItem(store);

    assert.equal(store.getItems(binding.sessionId).find((item) => item.id === "step:legacy").turnStatus, "completed");
    assert.equal(store.getSessionItem(binding.sessionId, "step:legacy").turnStatus, "completed");
    assert.equal(store.getTimelineItemWindow(binding.sessionId, { anchorId: "step:legacy" })
      .items.find((item) => item.id === "step:legacy").turnStatus, "completed");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an orphan item stays active while another Turn of the same Session is executing", async () => {
  const { directory, store, projector } = await fixture();
  try {
    insertOrphanItem(store);
    projector.project({ binding, event: event("turn.started") });

    // A live Turn proves the Session is not settled, so no item is rewritten.
    assert.equal(store.getItems(binding.sessionId).find((item) => item.id === "step:legacy").turnStatus, "inProgress");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("settlement still rewrites the stored row it can no longer read back", async () => {
  const { directory, store, projector } = await fixture();
  try {
    // The projection reports "completed" for this row, but the settlement path
    // must read the stored "inProgress" and converge it, or the row would stay
    // dirty forever behind the projection.
    insertOrphanItem(store);
    assert.equal(store.getItemsForTurn(binding.sessionId, "turn:legacy")
      .find((item) => item.id === "step:legacy").turnStatus, "completed");

    projector.project({ binding, event: event("turn.started", { turnId: "turn:legacy" }) });
    projector.project({ binding, event: event("turn.completed", { turnId: "turn:legacy" }) });

    assert.equal(store.getItemsForTurn(binding.sessionId, "turn:legacy", "", { rawTurnStatus: true })
      .find((item) => item.id === "step:legacy").turnStatus, "completed");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
