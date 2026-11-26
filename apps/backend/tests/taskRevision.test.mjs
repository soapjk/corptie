import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";

test("evolving a Task atomically freezes its prior revision as an immutable snapshot", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "corptie-task-revision-"));
  const store = new CorptieStore({
    dbPath: path.join(directory, "corptie.sqlite"),
    configPath: path.join(directory, "config.json")
  });
  try {
    await store.initialize();
    assert.equal(store.db.all("PRAGMA table_info(tasks)").some((column) => column.name === "goal"), false);
    assert.equal(store.db.all("PRAGMA table_info(task_snapshots)").some((column) => column.name === "goal"), false);
    const agent = store.createAgent({ name: "Revision worker", role: "independentContributor" });
    const project = store.createProject({
      name: "Continuous_project",
      contributorAgentIds: [agent.agentId]
    });
    const task = store.createTask({
      projectId: project.id,
      title: "First_problem"});
    store.upsertSession({
      id: "session:task-revision",
      title: "Task conversation",
      agent: "agent:test",
      provider: "test",
      status: "running"
    });
    store.bindSessionToTask("session:task-revision", task.id, project.id);

    for (const next of [
      { description: "Changed", lifecycleState: "completed" },
      { description: "Changed", priority: "high" },
      { description: "Changed", projectId: "another-project" },
      [], null
    ]) {
      assert.throws(() => store.reviseTask(task.id, {
        expectedRevision: 1, createdBySessionId: "session:task-revision", next
      }), { code: "TASK_REVISION_INVALID_FIELDS" });
    }
    assert.throws(() => store.reviseTask(task.id, {
      expectedRevision: 1, createdBySessionId: "session:task-revision",
      next: { }
    }), { code: "TASK_REVISION_EMPTY" });
    assert.equal(store.getTask(task.id).revision, 1);
    assert.equal(store.selectOne("SELECT COUNT(*) AS count FROM task_snapshots WHERE task_id=?", [task.id]).count, 0);

    store.appendSessionEvent({ eventId: "user-message:revision-user", sessionId: "session:task-revision",
      type: "SessionUserMessageCreated", producer: "user", surface: true,
      source: { type: "desktop" }, payload: { message: { text: "Please work on the second problem." } } });
    store.appendSessionEvent({ eventId: "user-message:revision-automation", sessionId: "session:task-revision",
      type: "SessionUserMessageCreated", producer: "user", surface: true,
      source: { type: "desktop", automationId: "automation:1" }, payload: {} });
    store.appendSessionEvent({ eventId: "user-message:revision-assistant", sessionId: "session:task-revision",
      type: "SessionUserMessageCreated", producer: "assistant", surface: true,
      source: { type: "desktop" }, payload: {} });
    for (const sourceMessageId of ["missing", "revision-automation", "revision-assistant"]) {
      assert.throws(() => store.reviseTask(task.id, {
        expectedRevision: 1, createdBySessionId: "session:task-revision", sourceMessageId,
        next: { }
      }), { code: "TASK_REVISION_SOURCE_INVALID" });
    }

    const result = store.reviseTask(task.id, {
      expectedRevision: 1,
      sourceMessageId: "revision-user",
      createdBySessionId: "session:task-revision",
      executionSummary: "First_problem completed.",
      completionEvidence: [{ kind: "test", value: "passed" }],
      next: {
        title: "Second_problem"}
    });

    assert.equal(result.task.title, "Second_problem");
    assert.equal(result.task.revision, 2);
    assert.equal(result.task.lifecycle_state, "in_progress");
    assert.equal(result.task.current_snapshot_id, result.snapshot.id);
    assert.equal(result.snapshot.title, "First_problem");
    assert.equal(result.snapshot.version, 1);
    assert.equal(result.snapshot.sourceMessageId, "user-message:revision-user");
    assert.deepEqual(result.snapshot.completionEvidence, [{ kind: "test", value: "passed" }]);
    assert.throws(
      () => store.db.run("UPDATE task_snapshots SET title='mutated' WHERE id=?", [result.snapshot.id]),
      /TASK_SNAPSHOT_IMMUTABLE/
    );
    assert.throws(
      () => store.reviseTask(task.id, {
        expectedRevision: 1,
        createdBySessionId: "session:task-revision",
        next: { title: "Stale_rewrite" }
      }),
      (error) => error.code === "TASK_REVISION_CONFLICT"
    );
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
