import assert from "node:assert/strict";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";

test("legacy import is atomic, rollback retains later messages, and conflict never overwrites the Timeline", async () => {
  const store = new CorptieStore({
    dbPath: ":memory:", configPath: "/unused-legacy-history-config", manageProcessEnvironment: false
  });
  try {
    await store.initialize({ resolveDataPath: false });
    store.upsertSession({ id: "session:test", title: "History", agent: "Test",
      provider: "provider:test", status: "complete", createdAt: "2026-01-01T00:00:00.000Z" });
    const item = { id: "item:legacy", turnId: "turn:legacy", turnStatus: "completed",
      type: "agentMessage", title: "Agent", text: "Imported history", createdAt: "2026-01-01T00:00:00.000Z" };
    const input = { sessionId: "session:test", providerId: "provider:test", items: [item] };
    const revision = store.stateRevision();
    let notifications = 0;
    store.setTimelineDirtyListener(() => { notifications += 1; });
    const original = store.db.run;
    const failure = new Error("injected repair receipt failure");
    store.db.run = function (sql, ...args) {
      if (sql.includes("INSERT INTO legacy_history_repairs")) throw failure;
      return original.call(this, sql, ...args);
    };
    try {
      assert.throws(() => store.importLegacyHistoryRepair(input), error => error === failure);
    } finally {
      store.db.run = original;
    }
    assert.equal(store.getLegacyHistoryRepair(input.sessionId), null);
    assert.equal(store.getSessionItem(input.sessionId, item.id), null);
    assert.deepEqual(store.selectAll("SELECT * FROM legacy_history_repair_items"), []);
    assert.equal(store.stateRevision(), revision);
    assert.equal(notifications, 0);
    assert.throws(() => store.importLegacyHistoryRepair({ ...input, items: [item, item] }), /Duplicate/);
    const imported = store.importLegacyHistoryRepair(input);
    assert.equal(imported.status, "imported");
    assert.equal(imported.imported_item_count, 1);
    assert.equal(notifications, 1);
    assert.ok(!store.listLegacyHistoryRepairCandidates({ createdBefore: "2100-01-01" })
      .some(entry => entry.session.id === input.sessionId));
    store.upsertTimelineItemProjection(input.sessionId, { ...item, id: "item:live", text: "Later message" });
    assert.equal(store.rollbackLegacyHistoryRepair(input.sessionId).status, "rolled_back");
    assert.equal(store.getSessionItem(input.sessionId, item.id), null);
    assert.equal(store.getSessionItem(input.sessionId, "item:live").text, "Later message");
    assert.deepEqual(store.selectAll("SELECT * FROM legacy_history_repair_items"), []);
    assert.equal(store.importLegacyHistoryRepair(input).status, "conflict");
    assert.equal(store.getSessionItem(input.sessionId, item.id), null);
    assert.equal(store.getSessionItem(input.sessionId, "item:live").text, "Later message");
    assert.deepEqual(store.selectAll("PRAGMA foreign_key_check"), []);
  } finally {
    await store.close();
  }
});

test("legacy import materializes the Turns its items belong to", async () => {
  const store = new CorptieStore({
    dbPath: ":memory:", configPath: "/unused-legacy-history-turns-config", manageProcessEnvironment: false
  });
  try {
    await store.initialize({ resolveDataPath: false });
    store.upsertSession({ id: "session:turns", title: "History", agent: "Test",
      provider: "provider:test", status: "complete", createdAt: "2026-01-01T00:00:00.000Z" });
    const items = [
      { id: "item:1", turnId: "turn:a", turnStatus: "completed", type: "userMessage",
        title: "You", text: "hi", createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "item:2", turnId: "turn:a", turnStatus: "completed", type: "agentMessage",
        title: "Agent", text: "done", presentationRole: "final_answer", createdAt: "2026-01-01T00:00:05.000Z" },
      // Every item of this Turn kept the provider's "inProgress". Only the
      // settled Session can name its outcome, which is what the importer passes.
      { id: "item:3", turnId: "turn:b", turnStatus: "inProgress", type: "commandExecution",
        title: "Bash", text: "ls", createdAt: "2026-01-01T00:01:00.000Z" }
    ];
    const input = {
      sessionId: "session:turns", providerId: "provider:test", bindingId: "binding:one",
      routingVersion: 3, turnFallbackStatus: "completed", items
    };
    assert.equal(store.importLegacyHistoryRepair(input).status, "imported");
    const turns = store.selectAll(
      `SELECT turn_id, execution_status, routing_version, final_item_id, started_at, ended_at
       FROM session_turns WHERE session_id = ? ORDER BY turn_id`, ["session:turns"]);
    assert.deepEqual(turns.map((turn) => [turn.turn_id, turn.execution_status,
      turn.routing_version, turn.final_item_id, turn.started_at, turn.ended_at]), [
      ["turn:a", "completed", 3, "item:2", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:05.000Z"],
      ["turn:b", "completed", 3, null, "2026-01-01T00:01:00.000Z", "2026-01-01T00:01:00.000Z"]
    ]);
    // Rolling back the imported timeline must not leave Turns pointing at it.
    store.rollbackLegacyHistoryRepair("session:turns");
    assert.deepEqual(store.selectAll("SELECT turn_id FROM session_turns WHERE session_id = ?",
      ["session:turns"]), []);
  } finally {
    await store.close();
  }
});
