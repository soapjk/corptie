import { prepareLegacySchemaFixture } from "./helpers/legacySchemaFixture.mjs";
import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";

async function createStore() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-eventsourcing-"));
  const store = new CorptieStore({
    dbPath: join(directory, "corptie.sqlite"),
    configPath: join(directory, "config.json")
  });
  await store.initialize();
  return { store, directory };
}

test("appendSessionEvent：sequence 单调递增且真实落库", async () => {
  const { store, directory } = await createStore();
  try {
    store.upsertSession({ id: "s1", title: "t", agent: "a", provider: "codex-app-server", status: "complete" });
    const e1 = store.appendSessionEvent({ eventId: "e1", sessionId: "s1", type: "user/message", payload: { text: "a" } });
    const e2 = store.appendSessionEvent({ eventId: "e2", sessionId: "s1", type: "assistant/message", payload: { text: "b" } });
    assert.equal(e1.sequence, 1);
    assert.equal(e2.sequence, 2);
    const listed = store.listSessionEvents("s1");
    assert.equal(listed.length, 2);
    assert.deepEqual(listed.map((e) => e.sequence), [1, 2]);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Automation Session 事件按原始 envelope、类型和时间戳可检索", async () => {
  const { store, directory } = await createStore();
  try {
    store.upsertSession({ id: "s1", title: "t", agent: "a", provider: "codex-app-server", status: "complete" });
    const envelope = {
      task: {
        automationId: "scheduled_task:b2",
        name: "Shadow exit monitor",
        trigger: { type: "processExit" },
        lastRunId: null,
        lastRunStatus: null
      },
      run: null
    };
    store.appendSessionEvent({
      eventId: "automation-created",
      sessionId: "s1",
      type: "ScheduledSessionTaskCreated",
      source: { type: "scheduled_session_task", automationId: "scheduled_task:b2" },
      payload: envelope,
      createdAt: "2026-08-24T00:56:04.649Z"
    });
    store.appendSessionEvent({
      eventId: "ordinary-message",
      sessionId: "s1",
      type: "user/message",
      payload: { text: "not automation" },
      createdAt: "2026-08-24T00:56:05.000Z"
    });

    const [event] = store.listSessionAutomationEvents("s1");
    assert.equal(event.type, "ScheduledSessionTaskCreated");
    assert.equal(event.createdAt, "2026-08-24T00:56:04.649Z");
    assert.deepEqual(event.payload, envelope);
    assert.deepEqual(event.source, { type: "scheduled_session_task", automationId: "scheduled_task:b2" });
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("appendSessionEvent：event_id 冲突时显式抛错，不返回虚假 sequence", async () => {
  const { store, directory } = await createStore();
  try {
    store.upsertSession({ id: "s1", title: "t", agent: "a", provider: "codex-app-server", status: "complete" });
    assert.equal(store.hasSessionEvent("dup"), false);
    store.appendSessionEvent({ eventId: "dup", sessionId: "s1", type: "message", payload: {} });
    assert.equal(store.hasSessionEvent("dup"), true);
    assert.throws(
      () => store.appendSessionEvent({ eventId: "dup", sessionId: "s1", type: "message", payload: {} }),
      /Duplicate event_id/
    );
    // 冲突未落库，sequence 仍为 1
    assert.equal(store.listSessionEvents("s1").length, 1);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("appendSessionEvent：surface / producer / call_id / source_event_seqs 落库", async () => {
  const { store, directory } = await createStore();
  try {
    store.upsertSession({ id: "s1", title: "t", agent: "a", provider: "codex-app-server", status: "complete" });
    const event = store.appendSessionEvent({
      eventId: "e1",
      sessionId: "s1",
      type: "tool/call",
      producer: "skill:foo",
      surface: false,
      callId: "call-1",
      sourceEventSeqs: [3],
      payload: { name: "run" }
    });
    assert.equal(event.producer, "skill:foo");
    assert.equal(event.surface, false);
    assert.equal(event.callId, "call-1");
    assert.deepEqual(event.sourceEventSeqs, [3]);

    const listed = store.listSessionEvents("s1");
    assert.equal(listed.length, 1);
    assert.equal(listed[0].producer, "skill:foo");
    assert.equal(listed[0].surface, false);
    assert.equal(listed[0].callId, "call-1");
    assert.deepEqual(listed[0].sourceEventSeqs, [3]);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("appendSessionEvent：surface 按类型推导（user/message → true）", async () => {
  const { store, directory } = await createStore();
  try {
    store.upsertSession({ id: "s1", title: "t", agent: "a", provider: "codex-app-server", status: "complete" });
    const event = store.appendSessionEvent({ eventId: "e1", sessionId: "s1", type: "user/message", payload: { text: "hi" } });
    assert.equal(event.surface, true);
    assert.equal(store.listSessionEvents("s1")[0].surface, true);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("listLatestSessionMessageTimes ignores streamed progress and keeps user/final reply activity", async () => {
  const { store, directory } = await createStore();
  try {
    store.upsertSession({ id: "s1", title: "t", agent: "a", provider: "codex-app-server", status: "complete" });
    store.appendSessionEvent({
      eventId: "message-1", sessionId: "s1", type: "user/message", surface: true,
      payload: { text: "hello" }, createdAt: "2026-08-20T01:00:00Z"
    });
    store.appendSessionEvent({
      eventId: "tool", sessionId: "s1", type: "tool/call", surface: false,
      payload: { name: "exec" }, createdAt: "2026-08-20T03:00:00Z"
    });
    store.appendSessionEvent({
      eventId: "message-2", sessionId: "s1", type: "CodexThreadCompleted", surface: false,
      payload: { hasAgentMessage: true }, createdAt: "2026-08-20T02:00:00Z"
    });
    store.appendSessionEvent({
      eventId: "chunk", sessionId: "s1", type: "assistant/chunk", surface: true,
      payload: { text: "still streaming" }, createdAt: "2026-08-20T04:00:00Z"
    });
    store.appendSessionEvent({
      eventId: "intermediate-assistant", sessionId: "s1", type: "assistant.message.completed", surface: true,
      payload: { text: "Claude commentary before a tool call" }, createdAt: "2026-08-20T04:30:00Z"
    });
    store.appendSessionEvent({
      eventId: "legacy-assistant-surface", sessionId: "s1", type: "assistant/message", surface: true,
      payload: { text: "Legacy commentary", itemType: "reasoning" }, createdAt: "2026-08-20T04:45:00Z"
    });
    store.appendSessionEvent({
      eventId: "empty-completion", sessionId: "s1", type: "CodexThreadCompleted",
      payload: { hasAgentMessage: false }, createdAt: "2026-08-20T05:00:00Z"
    });

    assert.equal(store.listLatestSessionMessageTimes().get("s1"), "2026-08-20T02:00:00Z");
    assert.equal(store.listLatestSessionMessageTimes(["s1"]).get("s1"), "2026-08-20T02:00:00Z");
    store.appendSessionEvent({
      eventId: "new-user", sessionId: "s1", type: "SessionUserMessageCreated",
      payload: { text: "follow-up" }, createdAt: "2026-08-20T06:00:00Z"
    });
    assert.equal(store.listLatestSessionMessageTimes(["s1"]).get("s1"), "2026-08-20T06:00:00Z");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Session 列表消息聚合使用稀疏索引且不创建临时排序 B-tree", async () => {
  const { store, directory } = await createStore();
  try {
    store.upsertSession({ id: "s1", title: "t", agent: "a", provider: "codex-app-server", status: "complete" });
    store.appendSessionEvent({
      eventId: "status-noise", sessionId: "s1", type: "ProviderSessionChanged",
      payload: { status: "running" }, createdAt: "2026-08-20T00:00:00Z"
    });
    store.appendSessionEvent({
      eventId: "message", sessionId: "s1", type: "SessionUserMessageCreated",
      payload: { text: "hello" }, createdAt: "2026-08-20T01:00:00Z"
    });
    store.appendSessionEvent({
      eventId: "completion", sessionId: "s1", type: "AgentTurnCompleted",
      payload: { hasAgentMessage: true }, createdAt: "2026-08-20T02:00:00Z"
    });

    const originalSelectAll = store.selectAll.bind(store);
    const capturedSQL = [];
    store.selectAll = (sql, params = []) => {
      capturedSQL.push(sql);
      return originalSelectAll(sql, params);
    };
    store.listLatestSessionMessageTimes();
    store.listSessionMessageCursors();
    store.selectAll = originalSelectAll;

    const plans = capturedSQL.map((sql) => originalSelectAll(`EXPLAIN QUERY PLAN ${sql}`)
      .map((row) => row.detail)
      .join("\n"));
    assert.match(plans[0], /idx_formal_message_time/);
    assert.match(plans[1], /idx_session_events_agent_message/);
    assert.doesNotMatch(plans.join("\n"), /USE TEMP B-TREE/);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Session 未读游标：只计算 Agent 正文并持久化单调已读回执", async () => {
  const { store, directory } = await createStore();
  try {
    store.upsertSession({ id: "s1", title: "t", agent: "a", provider: "codex-app-server", status: "running" });
    store.appendSessionEvent({ eventId: "user", sessionId: "s1", type: "user/message", payload: { text: "hi" } });
    store.appendSessionEvent({ eventId: "tool", sessionId: "s1", type: "tool/call", payload: { name: "exec" } });
    store.appendSessionEvent({
      eventId: "reasoning", sessionId: "s1", type: "assistant/message",
      payload: { text: "thinking", itemType: "reasoning" }
    });
    assert.deepEqual(store.listSessionMessageCursors().get("s1"), {
      lastAgentMessageSequence: 0,
      lastReadMessageSequence: 0
    });

    store.appendSessionEvent({
      eventId: "answer", sessionId: "s1", type: "assistant/message",
      payload: { text: "done", itemType: "agentMessage" }
    });
    assert.equal(store.lastAgentMessageSequence("s1"), 0, "a reply is not unread before the turn completes");
    const completion = store.appendSessionEvent({
      eventId: "completion", sessionId: "s1", type: "AgentTurnCompleted",
      payload: { hasAgentMessage: true, session: { status: "complete", summary: "done" } }
    });
    assert.equal(store.lastAgentMessageSequence("s1"), completion.sequence);
    const beforeRevision = store.stateRevision();
    assert.deepEqual(store.markSessionMessagesRead("s1", completion.sequence), {
      lastAgentMessageSequence: completion.sequence,
      lastReadMessageSequence: completion.sequence
    });
    assert.ok(store.stateRevision() > beforeRevision, "receipt change must invalidate the Session projection");

    const readRevision = store.stateRevision();
    store.markSessionMessagesRead("s1", 0);
    assert.equal(store.listSessionMessageCursors().get("s1").lastReadMessageSequence, completion.sequence);
    assert.equal(store.stateRevision(), readRevision, "an older receipt must be a no-op");
    assert.throws(() => store.markSessionMessagesRead("s1", completion.sequence + 1), /Invalid read sequence/);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Session 未读游标：迁移完成后新消息没有隐式已读回执", async () => {
  const { store, directory } = await createStore();
  try {
    store.upsertSession({ id: "s1", title: "t", agent: "a", provider: "codex-app-server", status: "complete" });
    const completion = store.appendSessionEvent({
      eventId: "completion", sessionId: "s1", type: "CodexThreadCompleted",
      payload: { hasAgentMessage: true, session: { status: "complete", summary: "done" } }
    });
    // A newly created Session after migration has no implicit receipt.
    assert.deepEqual(store.listSessionMessageCursors().get("s1"), {
      lastAgentMessageSequence: completion.sequence,
      lastReadMessageSequence: 0
    });
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("canonical completion migration repairs history as read and future receipts use one high-water mark", async () => {
  const { store, directory } = await createStore();
  const dbPath = join(directory, "corptie.sqlite");
  let reopened = null;
  try {
    store.upsertSession({ id: "s1", title: "t", agent: "a", provider: "codex-app-server", status: "complete" });
    const historical = [];
    for (let index = 1; index <= 10; index += 1) {
      historical.push(store.appendSessionEvent({
        eventId: `canonical-history-${index}`,
        sessionId: "s1",
        type: "turn.completed",
        payload: {
          turnId: `turn:${index}`,
          items: [{
            id: `answer:${index}`,
            turnId: `turn:${index}`,
            type: "agentMessage",
            presentationRole: "final_answer",
            text: `answer ${index}`
          }]
        }
      }));
    }
    assert.equal(store.lastAgentMessageSequence("s1"), 0);
    store.insertProviderInboxEvent({
      providerId: "codex-app-server",
      providerSessionId: "provider:s1",
      providerEventId: "provider:completion",
      bindingId: "binding:s1",
      logicalSessionId: "logical:s1",
      routingVersion: 1,
      providerSequence: 10,
      turnId: "turn:10",
      itemId: null,
      type: "turn.completed",
      occurredAt: "2026-08-26T10:00:00.000Z",
      receivedAt: "2026-08-26T10:00:00.010Z",
      payload: {},
      rawPayload: {}
    }, "s1");
    store.db.run(
      "DELETE FROM data_migrations WHERE migration_id = ?",
      ["session-events-canonical-agent-message-v2"]
    );
    prepareLegacySchemaFixture(store.db);
    store.db.run("PRAGMA user_version=0");
    await store.close();

    reopened = new CorptieStore({ dbPath, configPath: join(directory, "config.json") });
    await reopened.initialize();
    const historicalCursor = historical.at(-1).sequence;
    await assert.rejects(
      access(`${dbPath}.pre-canonical-unread-v2.backup`),
      (error) => error.code === "ENOENT",
      "startup migrations must not create a full database backup"
    );
    assert.deepEqual(reopened.canonicalUnreadMigrationAudit, {
      scannedEvents: 10,
      repairedEvents: 10,
      affectedSessions: 1,
      adjustedReceipts: 1
    });
    assert.deepEqual(reopened.listSessionMessageCursors().get("s1"), {
      lastAgentMessageSequence: historicalCursor,
      lastReadMessageSequence: historicalCursor
    });
    assert.equal(reopened.selectOne(
      "SELECT COUNT(*) AS count FROM session_events WHERE type = 'turn.completed' AND has_agent_message = 1"
    ).count, 10);

    const future = [];
    for (let index = 1; index <= 10; index += 1) {
      future.push(reopened.appendSessionEvent({
        eventId: `canonical-future-${index}`,
        sessionId: "s1",
        type: "turn.completed",
        payload: { hasAgentMessage: true, turnId: `turn:future:${index}` }
      }));
    }
    const latestFutureCursor = future.at(-1).sequence;
    assert.deepEqual(reopened.listSessionMessageCursors().get("s1"), {
      lastAgentMessageSequence: latestFutureCursor,
      lastReadMessageSequence: historicalCursor
    });
    assert.deepEqual(reopened.markSessionMessagesRead("s1", latestFutureCursor), {
      lastAgentMessageSequence: latestFutureCursor,
      lastReadMessageSequence: latestFutureCursor
    });
  } finally {
    if (reopened) await reopened.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("canonical completion migration tolerates retained events whose historical Session is absent", async () => {
  const { store, directory } = await createStore();
  const dbPath = join(directory, "corptie.sqlite");
  let reopened = null;
  try {
    const payload = { hasAgentMessage: true, turnId: "turn:deleted" };
    assert.equal(store.appendSessionEvent({
      eventId: "orphaned-canonical-completion", sessionId: "deleted-session", type: "turn.completed", payload
    }), null);
    // Current writers reject missing owners. Reproduce the old on-disk row
    // directly so the migration still has a real orphan to repair.
    store.db.run(`INSERT INTO session_events
      (event_id,session_id,sequence,type,payload_json,created_at)
      VALUES ('orphaned-canonical-completion','deleted-session',1,'turn.completed',?,?)`,
      [JSON.stringify(payload), new Date().toISOString()]);
    store.db.run(
      "DELETE FROM data_migrations WHERE migration_id = ?",
      ["session-events-canonical-agent-message-v2"]
    );
    prepareLegacySchemaFixture(store.db);
    store.db.run("PRAGMA user_version=0");
    await store.close();

    reopened = new CorptieStore({ dbPath, configPath: join(directory, "config.json") });
    await reopened.initialize();

    assert.deepEqual(reopened.canonicalUnreadMigrationAudit, {
      scannedEvents: 1,
      repairedEvents: 1,
      affectedSessions: 1,
      adjustedReceipts: 0
    });
    assert.equal(reopened.selectOne(
      "SELECT has_agent_message FROM session_events WHERE event_id = ?",
      ["orphaned-canonical-completion"]
    ).has_agent_message, 1);
    assert.equal(reopened.selectOne(
      "SELECT 1 FROM session_read_receipts WHERE session_id = ?",
      ["deleted-session"]
    ), null);
  } finally {
    if (reopened) await reopened.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("deleting a Session retains an inert tombstone and audit events without allowing resurrection", async () => {
  const { store, directory } = await createStore();
  try {
    const agent = store.createAgent({ id: "agent:deleted-session", name: "Deleted Session" });
    store.createProject({
      id: "work:shared", name: "Shared", contributorAgentIds: [agent.agentId]
    });
    store.upsertSession({
      id: "session:deleted",
      title: "Original title",
      agent: "Agent",
      provider: "provider-neutral-fixture",
      status: "complete",
      projectId: "work:shared",
      sessionKind: "projectChat"
    });
    store.appendSessionEvent({
      eventId: "retained-audit-event",
      sessionId: "session:deleted",
      type: "turn.completed",
      payload: { hasAgentMessage: true, turnId: "turn:1" }
    });

    assert.equal(store.deleteSession("session:deleted"), true);
    assert.equal(store.deleteSession("session:deleted"), false);
    assert.equal(store.getSession("session:deleted"), null);
    assert.deepEqual(store.listSessions({ archived: false }), []);
    assert.deepEqual(store.listSessions({ archived: true }), []);
    assert.equal(store.listSessionEvents("session:deleted").length, 1);

    const tombstone = store.selectOne(
      "SELECT title, status, archived, pinned, deleted_at FROM sessions WHERE id = ?",
      ["session:deleted"]
    );
    assert.equal(tombstone.title, "Original title");
    assert.equal(tombstone.status, "deleted");
    assert.equal(tombstone.archived, 1);
    assert.equal(tombstone.pinned, 0);
    assert.ok(tombstone.deleted_at);

    assert.equal(store.upsertSession({
      id: "session:deleted",
      title: "Provider tried to resurrect this",
      agent: "Agent",
      provider: "another-provider",
      status: "running"
    }), false);
    assert.equal(store.selectOne(
      "SELECT title FROM sessions WHERE id = ?",
      ["session:deleted"]
    ).title, "Original title");

    store.upsertSession({
      id: "session:replacement",
      title: "Replacement",
      agent: "Agent",
      provider: "another-provider",
      status: "complete",
      projectId: "work:shared",
      sessionKind: "projectChat"
    });
    assert.equal(store.getProjectChatSession("work:shared").id, "session:replacement");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("deleting a Worker Session keeps its logical identity on the tombstone", async () => {
  const { store, directory } = await createStore();
  try {
    store.upsertSession({
      id: "session:worker",
      title: "Worker",
      agent: "Agent",
      provider: "provider-neutral-fixture",
      status: "complete"
    });
    const agent = store.createAgent({ id: "agent:worker-event", name: "Worker Event", role: "independentContributor" });
    store.createProject({
      id: "work:worker", name: "Project", contributorAgentIds: [agent.agentId]
    });
    store.createWorkerSession({
      id: "session:worker",
      projectId: "work:worker",
      title: "Project-item"
    });
    store.bindSessionToWorkerSession("session:worker", "session:worker", "work:worker");
    assert.equal(store.getWorkerSession("session:worker").legacy_session_id, "session:worker");

    store.deleteSession("session:worker");

    const tombstone = store.selectOne(
      "SELECT project_id, logical_session_id, deleted_at FROM logical_sessions WHERE logical_session_id = ?",
      ["session:worker"]
    );
    assert.equal(tombstone.project_id, "work:worker");
    assert.equal(tombstone.logical_session_id, "session:worker");
    assert.ok(tombstone.deleted_at);
    assert.deepEqual(store.sessionAssociationIssues(), []);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("session_logs：创建 session 即建立 1:1 log，事件指向该 log", async () => {
  const { store, directory } = await createStore();
  try {
    store.upsertSession({ id: "s1", title: "t", agent: "a", provider: "codex-app-server", status: "complete" });
    const log = store.selectOne("SELECT * FROM session_logs WHERE session_id = ?", ["s1"]);
    assert.ok(log, "session_log 应存在");
    assert.equal(log.id, "log:s1");

    const event = store.appendSessionEvent({ eventId: "e1", sessionId: "s1", type: "message", payload: {} });
    assert.equal(event.logId, "log:s1");
    const row = store.selectOne("SELECT log_id FROM session_events WHERE event_id = ?", ["e1"]);
    assert.equal(row.log_id, "log:s1");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("has_agent_message migration is retryable and removes JSON from hot cursor reads", async () => {
  const { store, directory } = await createStore();
  const dbPath = join(directory, "corptie.sqlite");
  try {
    store.upsertSession({ id: "s1", title: "t", agent: "a", provider: "codex-app-server", status: "complete" });
    store.appendSessionEvent({
      eventId: "completion",
      sessionId: "s1",
      type: "AgentTurnCompleted",
      payload: { hasAgentMessage: true, text: "sensitive message that must not enter metrics" }
    });
    store.db.run("UPDATE session_events SET has_agent_message = 0");
    store.db.run("DELETE FROM data_migrations WHERE migration_id = ?", ["session-events-has-agent-message-v1"]);
    prepareLegacySchemaFixture(store.db);
    store.db.run("PRAGMA user_version=0");
    await store.close();

    const reopened = new CorptieStore({ dbPath, configPath: join(directory, "config.json") });
    await reopened.initialize();
    assert.equal(reopened.selectOne(
      "SELECT has_agent_message FROM session_events WHERE event_id = ?",
      ["completion"]
    ).has_agent_message, 1);
    assert.equal(reopened.lastAgentMessageSequence("s1"), 1);

    const originalSelectAll = reopened.selectAll.bind(reopened);
    const sql = [];
    reopened.selectAll = (statement, params = []) => {
      sql.push(statement);
      return originalSelectAll(statement, params);
    };
    reopened.listSessionMessageCursors();
    assert.doesNotMatch(sql.join("\n"), /json_extract/i);
    assert.match(sql.join("\n"), /has_agent_message/);
    await reopened.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy schema migrates the cursor column without creating a full database backup", async () => {
  const { store, directory } = await createStore();
  const dbPath = join(directory, "corptie.sqlite");
  try {
    await store.close();
    const legacy = new DatabaseSync(dbPath);
    prepareLegacySchemaFixture(legacy);
    legacy.exec(`
      PRAGMA user_version=0;
      DROP TRIGGER IF EXISTS formal_message_insert;
      DROP TRIGGER IF EXISTS formal_message_delete;
      DROP TRIGGER IF EXISTS formal_message_update;
      DROP TRIGGER IF EXISTS memory_sequence_insert;
      DROP TRIGGER IF EXISTS memory_sequence_delete;
      DROP TRIGGER IF EXISTS memory_sequence_update;
      DROP INDEX IF EXISTS idx_session_events_agent_message;
      DROP INDEX IF EXISTS idx_session_events_formal_message;
      DROP INDEX IF EXISTS idx_session_events_conversation_activity;
      DROP TRIGGER IF EXISTS state_sync_session_events_agent_message_insert;
      DELETE FROM data_migrations WHERE migration_id = 'session-events-has-agent-message-v1';
      ALTER TABLE session_events DROP COLUMN has_agent_message;
    `);
    legacy.close();

    const migrated = new CorptieStore({ dbPath, configPath: join(directory, "config.json") });
    await migrated.initialize();
    await assert.rejects(
      access(`${dbPath}.pre-sqlite-performance-v1.backup`),
      (error) => error.code === "ENOENT",
      "startup migrations must not create a full database backup"
    );
    assert.ok(migrated.selectAll("PRAGMA table_info(session_events)")
      .some((column) => column.name === "has_agent_message"));
    await migrated.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("sequence history pages are latest-first windows returned ascending without overlap", async () => {
  const { store, directory } = await createStore();
  try {
    store.upsertSession({ id: "paged", title: "t", agent: "a", provider: "codex-app-server", status: "complete" });
    for (let sequence = 1; sequence <= 520; sequence += 1) {
      store.appendSessionEvent({
        eventId: `event-${sequence}`,
        sessionId: "paged",
        type: "tool/call",
        payload: { sequence }
      });
    }
    const latest = store.listSessionEventPage("paged", { limit: 200 });
    const prior = store.listSessionEventPage("paged", { beforeSequence: latest[0].sequence, limit: 200 });
    const oldest = store.listSessionEventPage("paged", { beforeSequence: prior[0].sequence, limit: 200 });
    assert.deepEqual([latest[0].sequence, latest.at(-1).sequence], [321, 520]);
    assert.deepEqual([prior[0].sequence, prior.at(-1).sequence], [121, 320]);
    assert.deepEqual([oldest[0].sequence, oldest.at(-1).sequence], [1, 120]);
    const sequences = [...oldest, ...prior, ...latest].map((event) => event.sequence);
    assert.equal(new Set(sequences).size, 520);
    assert.deepEqual(sequences, sequences.toSorted((left, right) => left - right));
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("query observability aggregates safe fingerprints and iterate releases on early exit", async () => {
  const { store, directory } = await createStore();
  try {
    store.selectOne("SELECT 'private-message' AS value, ? AS parameter", ["secret-payload"]);
    store.selectOne("SELECT 'another-message' AS value, ? AS parameter", ["different-secret"]);
    let visited = 0;
    for (const _row of store.iterate("SELECT name FROM sqlite_master ORDER BY name LIMIT 100")) {
      visited += 1;
      break;
    }
    assert.equal(visited, 1);
    const snapshot = store.queryMetrics({ limit: 1000 });
    const metric = snapshot.queries.find((entry) => entry.normalizedSql === "select ? as value, ? as parameter");
    assert.equal(metric.calls, 2);
    assert.equal(metric.totalRows, 2);
    assert.ok(snapshot.queries.some((entry) => entry.operation === "iterate" && entry.totalRows === 1));
    const serialized = JSON.stringify(snapshot);
    assert.doesNotMatch(serialized, /private-message|another-message|secret-payload|different-secret/);
    assert.equal(typeof snapshot.eventLoopDelayMilliseconds.p95, "number");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an interrupted resident timestamp backfill serves ordered history and resumes archived sessions", async t => {
  const {backfillStoreHistory} = await import("../src/store/migrations/historyBackfill.mjs");
  const store = new CorptieStore({ dbPath: ":memory:", configPath: "/unused", manageProcessEnvironment: false });
  await store.initialize({ resolveDataPath: false, deferHistoryBackfill: true, initializeRuntimeIndexes: false });
  t.after(() => store.close());
  for (const id of ["resident","archived"]) {
    store.upsertSession({id, title:id, provider:"test", status:"complete"});
    for (const [sequence,date] of [[1,"2026-09-08"],[2,"2026-01-01"]]) {
      store.appendSessionEvent({sessionId:id, eventId:id+sequence, type:"user.message.accepted",surface:false,createdAt:date});
    }
  }
  store.db.run("UPDATE sessions SET archived=1 WHERE id='archived'");
  store.db.run("DELETE FROM session_formal_messages");
  const times = () => [...store.listLatestSessionMessageTimes(["resident","archived"]).values()];
  const expected = ["2026-09-08","2026-09-08"];
  assert.deepEqual(times(),expected);
  await assert.rejects(backfillStoreHistory(store.db, {onResidentReady() {throw new Error("restart");}}), /restart/);
  assert.deepEqual(store.selectAll("SELECT DISTINCT session_id FROM session_formal_messages"),[{session_id:"resident"}]);
  assert.deepEqual(times(),expected);
  // A process restart discards temporary page storage but retains the committed cursor.
  store.db.run("DROP TABLE temp.event_page; DROP TABLE temp.confirmed_event_rows");
  await backfillStoreHistory(store.db);
  assert.deepEqual(times(),expected);
  assert.equal(store.selectAll("SELECT * FROM migration_row_progress").length,0);
});
