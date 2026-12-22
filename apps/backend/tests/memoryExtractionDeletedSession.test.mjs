import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { AsyncCorptieStore } from "../src/store/asyncCorptieStore.mjs";
import { AsyncMemoryExtractionScheduler } from "../src/application/asyncMemoryExtractionScheduler.mjs";
import { knowledgeCommand } from "../src/application/knowledgeCommandPort.mjs";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-memory-deleted-"));
  const paths = { dbPath: join(directory, "corptie.sqlite"), configPath: join(directory, "config.json"), dataRoot: directory };
  const seed = new CorptieStore(paths);
  try {
    await seed.initialize({ initializeRuntimeIndexes: false });
    const agent = seed.createAgent({ id: "agent:knowledge", name: "Knowledge", role: "independentContributor" });
    seed.createProject({ id: "work:one", name: "One", contributorAgentIds: [agent.agentId] });
    seed.createWorkerSession({ id: "session:worker-one", projectId: "work:one", title: "One", mainAgentId: agent.agentId });
    seed.createSession({ id: "session:live", title: "Live", provider: "test-provider", status: "idle",
      sessionKind: "worker", agentId: agent.agentId, projectId: "work:one", workerSessionId: "session:worker-one" });
    seed.createWorkerSession({ id: "session:worker-gone", projectId: "work:one", title: "Gone", mainAgentId: agent.agentId });
    seed.createSession({ id: "session:gone", title: "Gone", provider: "test-provider", status: "idle",
      sessionKind: "worker", agentId: agent.agentId, projectId: "work:one", workerSessionId: "session:worker-gone" });
    seed.enqueueMemoryExtraction("session:gone", "message_committed", "1970-01-01T00:00:00.000Z");
    seed.deleteSession("session:gone");
  } finally { await seed.close(); }
  const store = new AsyncCorptieStore({ ...paths, readConcurrency: 1, startupTimeoutMs: 15000, writeTimeoutMs: 10000 });
  await store.initialize();
  const rows = () => {
    const db = new DatabaseSync(paths.dbPath);
    try { return db.prepare("SELECT * FROM memory_extraction_jobs").all(); } finally { db.close(); }
  };
  return { store, paths, rows, close: async () => { await store.close(); await rm(directory, { recursive: true, force: true }); } };
}

test("orphan extraction jobs never re-enter the scheduler and are settled to skipped on start", async () => {
  const f = await fixture();
  let extracted = 0, failed = 0;
  const original = console.error;
  console.error = (...args) => { if (String(args[0]).includes("[memory-extraction] scheduler failed")) failed++; };
  try {
    assert.equal(await f.store.query("memorySchedulerNextMemoryExtractionJob", []), null, "deleted Session job is not selectable");
    assert.equal(await f.store.query("memorySchedulerNextMemoryExtractionWakeAt", []), null, "deleted Session job does not keep a wake alive");
    assert.equal(await f.store.query("memorySchedulerCountPendingMemoryExtractionJobs", []), 0);

    const scheduler = new AsyncMemoryExtractionScheduler({ store: f.store, extractor: {
      async extractPageFromSession() { extracted++; return { memories: [], hasMore: false }; }
    }, minimumWakeDelayMs: 5 });
    await scheduler.start();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(extracted, 0, "the deleted Session is never extracted");
    assert.equal(failed, 0, "no scheduler-failed spam");
    const jobs = f.rows();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].state, "skipped");
    assert.equal(jobs[0].last_error, "SESSION_NOT_FOUND");
    await scheduler.close();
  } finally { console.error = original; await f.close(); }
});

test("finishing a job whose Session was deleted is a durable terminal write across the Worker boundary", async () => {
  const f = await fixture();
  try {
    assert.equal(await f.store.query("memorySchedulerNextMemoryExtractionJob", []), null, "the orphan is invisible to scheduling");
    // A job selected just before the deletion still has to be settleable: the
    // terminal write must not require a live Session in the Worker domain.
    const raw = new CorptieStore(f.paths);
    await raw.initialize({ resolveDataPath: false, performMigrations: false, initializeRuntimeIndexes: false });
    try {
      raw.enqueueMemoryExtraction("session:gone", "message_committed", "1970-01-01T00:00:00.000Z");
      const job = raw.listMemoryExtractionJobs().find(j => j.session_id === "session:gone");
      assert.equal(job.state, "queued");
      assert.ok(raw.getSession("session:gone") == null || raw.getSession("session:gone").deletedAt, "session is soft-deleted");
      await knowledgeCommand(f.store, "memorySchedulerFinishMemoryExtractionJob", ["session:gone", {
        error: "SESSION_NOT_FOUND", retryAt: null, terminalState: "skipped",
        expectedUpdatedAt: job.updated_at }], { operationId: "finish-deleted-session" });
      const settled = f.rows().find(j => j.session_id === "session:gone");
      assert.equal(settled.state, "skipped");
      assert.equal(settled.last_error, "SESSION_NOT_FOUND");
    } finally { await raw.close({ checkpoint: false }); }
  } finally { await f.close(); }
});
