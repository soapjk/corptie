import assert from "node:assert/strict";
import test from "node:test";
import { loadMigrationSteps } from "../src/store/migrations/runVersionedMigrations.mjs";
import { clientProjectionFixture } from "./helpers/clientProjectionFixture.mjs";
import { emptyDatabase, upgrade } from "./helpers/sessionIdentityFixture.mjs";

const time = n => "2099-01-01T00:00:" + String(n).padStart(2, "0") + ".000Z";

test("creation, waiting, resuming and terminal transitions advance the same sort time across both clients", async t => {
  const { seed, store, addSession } = await clientProjectionFixture(t);
  const row = addSession();
  const sessionId = row.id;
  assert.equal(row.sortAt, row.createdAt);
  const initial = await store.readClientControlPlaneSnapshot({});
  const first = initial.state.sessions.find(item => item.id === sessionId);
  assert.equal(first.lastMessageAt, null);
  assert.equal(first.sortAt, row.createdAt);
  const turn = { sessionId, bindingId: "binding:work", routingVersion: 1, turnId: "turn:1" };
  async function project(executionStatus, n, extra) {
    const revision = seed.stateRevision();
    seed.upsertSessionTurn({ ...turn, executionStatus, updatedAt: time(n), ...extra });
    const desktop = await store.readClientControlPlaneChanges(revision, {});
    const mobile = await store.readClientInventoryChanges(revision);
    for (const delta of [desktop, mobile]) {
      const session = delta.upserts.sessions.find(s => s.id === sessionId);
      assert.equal(session.executionStatus, executionStatus);
      assert.equal(session.lastMessageAt, null);
      assert.equal(session.sortAt, time(n));
    }
  }
  await project("running", 1, { startedAt: time(1) });
  seed.upsertSessionTurn({ ...turn, executionStatus: "running", providerSequence: 3,
    syncHealth: "degraded", updatedAt: time(2) });
  assert.equal(seed.getSession(sessionId).sortAt, time(1));
  await project("blocked", 3);
  await project("running", 4);
  await project("completed", 5, { endedAt: time(5) });
  seed.upsertSessionTurn({ ...turn, executionStatus: "running", updatedAt: time(6) });
  assert.equal(seed.getSession(sessionId).sortAt, time(5));
  await project("running", 7, { turnId: "turn:2", startedAt: time(7) });
  await project("failed", 8, { turnId: "turn:2", endedAt: time(8) });
  await project("running", 9, { turnId: "turn:3", startedAt: time(9) });
  await project("cancelled", 10, { turnId: "turn:3", endedAt: time(10) });
});

test("only formal messages advance message time and sort time, including user-only sync deltas", async t => {
  const { seed, store, addSession } = await clientProjectionFixture(t);
  const row = addSession();
  const append = (type, n, payload = {}) => seed.appendSessionEvent({
    eventId: "e:" + n, sessionId: row.id, type, payload, createdAt: time(n)
  });
  for (const [n, type] of ["tool.started", "tool.progress", "assistant.message.delta",
    "assistant.message.completed"].entries()) {
    append(type, n, { item: { presentationRole: "commentary", text: "working" } });
    assert.equal(seed.getSession(row.id).sortAt, row.createdAt);
  }
  for (const [n, type] of [[5, "SessionUserMessageCreated"], [6, "user/message"],
      [7, "user.message.accepted"], [8, "CodexThreadCompleted"]]) {
    const revision = seed.stateRevision();
    append(type, n, n === 8 ? { hasAgentMessage: true } : {});
    for (const delta of [await store.readClientControlPlaneChanges(revision, {}),
      await store.readClientInventoryChanges(revision)]) {
      const session = delta.upserts.sessions.find(item => item.id === row.id);
      assert.equal(session.sortAt, time(n));
      assert.equal(session.lastMessageAt, time(n));
    }
  }
  append("user/message", 4);
  assert.equal(seed.getSession(row.id).sortAt, time(8));
});

test("session pages ignore progress, repeated status and metadata updates, breaking time ties by ID", async t => {
  const { seed, addSession } = await clientProjectionFixture(t);
  const b = addSession("session:b");
  const a = addSession("session:a");
  assert.ok(a.sortOrder < b.sortOrder);
  for (const { id } of [b, a]) {
    seed.db.run("UPDATE sessions SET status='running',updated_at=? WHERE id=?", [time(1), id]);
    assert.equal(seed.getSession(id).sortAt, time(1));
  }
  seed.db.run("UPDATE sessions SET status='running',summary='progress',progress=0.8,updated_at=? WHERE id=?",
    [time(2), b.id]);
  const page = seed.listSessionPage({ limit: 1 });
  assert.equal(page.items[0].id, a.id);
  assert.deepEqual(page.nextCursor, { sortAt: time(1), id: a.id });
  const next = seed.listSessionPage({ limit: 1, cursor: page.nextCursor });
  assert.equal(next.items[0].id, b.id);
  assert.equal(next.items[0].sortAt, time(1));
  assert.equal(next.hasMore, false);
  assert.throws(() => seed.listSessionPage({ cursor: { updatedAt: time(2), id: b.id } }),
    { code: "INVALID_SESSION_CURSOR" });
});

test("v49 upgrade preserves data and uses creation, formal messages and recorded turn boundaries only", t => {
  const db = emptyDatabase(t);
  upgrade(db, loadMigrationSteps().filter(entry => entry.version <= 49));
  for (const id of ["untouched", "chat", "active", "ended"]) {
    db.run("INSERT INTO sessions(id,title,agent,provider,status,session_kind,created_at,updated_at) " +
      "VALUES(?,?,'Agent','test','complete','assistantChat',?,?)", [id, id, time(1), time(50)]);
  }
  db.run("INSERT INTO session_formal_messages VALUES('input','chat','2099-01-01T08:00:05+08:00')");
  for (const [id, status, end] of [["active", "running", null], ["ended", "completed", time(9)]]) {
    db.run("INSERT INTO session_turns(session_id,binding_id,routing_version,turn_id,execution_status," +
      "started_at,ended_at,updated_at) VALUES(?,'b',1,'t',?,?,?,?)", [id, status, time(7), end, time(45)]);
  }
  upgrade(db);
  assert.deepEqual(db.all("SELECT title,sort_at FROM sessions ORDER BY sort_at DESC").map(r => [r.title, r.sort_at]),
    [["ended", time(9)], ["active", time(7)], ["chat", time(5)], ["untouched", time(1)]]);
  assert.equal(db.get("SELECT count(*) AS n FROM sessions WHERE updated_at=?", [time(50)]).n, 4);
  assert.equal(upgrade(db), false);
  assert.deepEqual(db.all("PRAGMA foreign_key_check"), []);
});
