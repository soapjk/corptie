import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MemoryExtractor } from "../src/application/memoryExtractor.mjs";
import { HubService } from "../src/application/hubService.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-task-memory-"));
  const dbPath = join(directory, "corptie.sqlite");
  const configPath = join(directory, "config.json");
  const store = new CorptieStore({ dbPath, configPath });
  await store.initialize();
  const agent = store.createAgent({ id: "agent:memory", name: "Memory", role: "independentContributor" });
  store.createProject({
    id: "work:memory", name: "Memory_lifecycle", contributorAgentIds: [agent.agentId]
  });
  for (const workerSessionId of ["session:worker-one", "session:worker-two"]) {
    store.createWorkerSession({
      id: workerSessionId,
      projectId: "work:memory",
      mainAgentId: agent.agentId,
      title: workerSessionId.replace(":", "_")
    });
  }
  return { directory, dbPath, configPath, store };
}

function start(store, workerSessionId, sessionId) {
  return store.createSession({
    id: sessionId,
    title: sessionId,
    sessionKind: "worker",
    provider: "codex-app-server",
    status: "running",
    projectId: "work:memory",
    workerSessionId,
    agentId: "agent:memory"
  });
}

test("Task memory lifecycle starts empty, upserts from execution context, reloads, and stays isolated", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(f.store.listMemoriesByOwner("workerSession", "session:worker-one"), []);
    assert.throws(
      () => f.store.createMemory({
        ownerType: "workerSession",
        ownerId: "session:worker-one",
        workerSessionId: "session:worker-one",
        sourceSessionId: "session:not-started",
        kind: "fact",
        content: "placeholder"
      }),
      { code: "TASK_NOT_STARTED" }
    );

    start(f.store, "session:worker-one", "session:one");
    start(f.store, "session:worker-two", "session:two");
    f.store.upsertTimelineItemProjection("session:one", { id: "event:one", type: "userMessage", text: "记住 Initial implementation context" });
    f.store.appendSessionEvent({
      eventId: "event:one",
      sessionId: "session:one",
      type: "SessionUserMessageCreated",
      source: { type: "desktop" }, producer: "user", payload: { message: { id: "event:one", text: "记住 Initial implementation context" } }
    });

    const extractor = new MemoryExtractor({
      store: f.store,
      classifyMany: async (events) => [{ eventSequence: events[0].sequence,
        retention: { basis: "explicit_memory", evidenceIndex: 0 },
        evidence: events[0].text, content: "Initial implementation context", kind: "fact",
        scope: "workerSession", scopeRationale: "Task context", rationale: "Durable context",
        confidence: 0.8, conflict: false, primaryTopic: "programming" }]
    });
    const created = await extractor.extractFromSession("session:one");
    assert.equal(created.length, 1);
    assert.equal(created[0].owner_type, "workerSession");
    assert.equal(created[0].owner_id, "session:worker-one");
    assert.equal(created[0].worker_session_id, "session:worker-one");
    assert.equal(created[0].source_session_id, "session:one");
    assert.equal(created[0].source_event_sequence, 1);

    const updated = await extractor.extractFromSession("session:one", {}, { reprocess: true });
    assert.equal(updated.length, 0);
    assert.equal(f.store.getMemory(created[0].id).content, "Initial implementation context");
    assert.equal(f.store.getMemory(created[0].id).version, 1);
    assert.equal(f.store.listMemoriesByOwner("workerSession", "session:worker-one").length, 1);
    assert.deepEqual(f.store.listMemoriesByOwner("workerSession", "session:worker-two"), []);
    assert.deepEqual(
      (await new HubService({ store: f.store }).retrieveMemory("verification", {
        workerSessionId: "session:worker-two"
      }, { touch: false })).map((memory) => memory.id),
      []
    );
    assert.throws(
      () => f.store.createMemory({
        ownerType: "workerSession",
        ownerId: "session:worker-two",
        workerSessionId: "session:worker-two",
        sourceSessionId: "session:one",
        kind: "fact",
        content: "cross-task leak"
      }),
      { code: "INVALID_MEMORY_SOURCE_SESSION" }
    );

    await f.store.close();
    f.store = new CorptieStore({ dbPath: f.dbPath, configPath: f.configPath });
    await f.store.initialize();
    const reloaded = f.store.listMemoriesByOwner("workerSession", "session:worker-one");
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0].owner_type, "workerSession");
    assert.equal(reloaded[0].content, "Initial implementation context");
    assert.equal(reloaded[0].worker_session_id, "session:worker-one");
    assert.deepEqual(f.store.listMemoryPage({ sourceSessionId: "session:one", sourceItemId: "event:one" })
      .items.map(item => item.id), [created[0].id]);
    assert.deepEqual(f.store.listActiveMemoryMarkers("session:one", ["event:one"]).markers.map(item => item.count), [1]);
    assert.deepEqual(f.store.listMemoriesByOwner("workerSession", "session:worker-two"), []);
    assert.deepEqual(
      f.store.stateConsistencyIssues().filter((issue) => issue.code.startsWith("memory_")),
      []
    );
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("association migration quarantines legacy placeholder and orphan Task memories", async () => {
  const f = await fixture();
  try {
    // Isolate the pre-unification migration from the active Session schema.
    f.store.db.run("CREATE TEMP TABLE memories AS SELECT *, worker_session_id AS task_id FROM main.memories WHERE 0");
    f.store.db.run("CREATE TEMP TABLE tasks(id TEXT, current_session_id TEXT, project_id TEXT)");
    f.store.db.run("INSERT INTO tasks VALUES ('task:one',NULL,'work:memory')");
    f.store.db.run("CREATE TEMP TABLE sessions(id TEXT, task_id TEXT, project_id TEXT)");
    f.store.db.run("CREATE TEMP TABLE data_migrations(migration_id TEXT, applied_at TEXT)");
    f.store.db.run("CREATE TEMP TABLE quarantined_task_memories AS SELECT * FROM main.quarantined_session_memories WHERE 0");
    const timestamp = "2026-08-22T00:00:00.000Z";
    f.store.db.run(
      `INSERT INTO memories (
         id, owner_type, owner_id, kind, content, created_at, updated_at
       ) VALUES (?, 'task', ?, 'fact', ?, ?, ?)`,
      ["memory:placeholder", "task:one", "Predefined placeholder memory", timestamp, timestamp]
    );
    f.store.db.run(
      `INSERT INTO memories (
         id, owner_type, owner_id, kind, content, created_at, updated_at
       ) VALUES (?, 'task', ?, 'fact', ?, ?, ?)`,
      ["memory:orphan", "task:missing", "Cross-item orphan", timestamp, timestamp]
    );

    f.store.migrateTaskMemoryAssociations();

    assert.equal(f.store.getMemory("memory:placeholder"), null);
    assert.equal(f.store.getMemory("memory:orphan"), null);
    assert.deepEqual(
      f.store.selectAll("SELECT memory_id, reason FROM quarantined_task_memories ORDER BY memory_id"),
      [
        { memory_id: "memory:orphan", reason: "task_missing" },
        { memory_id: "memory:placeholder", reason: "task_not_started" }
      ]
    );
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});
