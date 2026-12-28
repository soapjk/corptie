import { prepareLegacySchemaFixture } from "./helpers/legacySchemaFixture.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";

test("integration run and items roll back together on invalid items and enclosing transaction failure", async () => {
  const store = new CorptieStore({
    dbPath: ":memory:", configPath: "/unused-integration-repository-config",
    manageProcessEnvironment: false
  });
  try {
    await store.initialize({ resolveDataPath: false });
    let notifications = 0;
    store.setStateDirtyListener(() => { notifications += 1; });
    const item = { worktreeId: "worktree:test", workerSessionId: "session:worker-test", sourceHeadOid: "abc" };
    const input = { id: "integration:test", repositoryId: "repository:test", projectId: "project:test",
      mainHeadBefore: "def", items: [item] };
    const revision = store.stateRevision();
    assert.throws(() => store.createRepositoryIntegrationRun({ ...input, items: [item, item] }), /UNIQUE/);
    assert.equal(store.getRepositoryIntegrationRun(input.id), null);
    assert.deepEqual(store.selectAll("SELECT * FROM repository_integration_items"), []);
    assert.equal(store.stateRevision(), revision);
    assert.equal(notifications, 0);
    const failure = new Error("enclosing transaction failed");
    assert.throws(() => store.runInTransaction(() => {
      store.createRepositoryIntegrationRun(input);
      store.updateRepositoryIntegrationItem(input.id, item.worktreeId, { status: "conflict", conflictFiles: ["source.mjs"] });
      assert.equal(notifications, 0);
      throw failure;
    }), error => error === failure);
    assert.equal(store.getRepositoryIntegrationRun(input.id), null);
    assert.equal(store.stateRevision(), revision);
    assert.equal(notifications, 0);
    store.runInTransaction(() => {
      store.createRepositoryIntegrationRun(input);
      store.updateRepositoryIntegrationItem(input.id, item.worktreeId, { status: "merged", mergedMainHead: "ghi" });
      store.updateRepositoryIntegrationRun(input.id, { status: "completed", mainHeadAfter: "ghi" });
    });
    assert.equal(notifications, 1);
    const result = store.getLatestRepositoryIntegrationRun(input.repositoryId, input.projectId);
    assert.equal(result.status, "completed");
    assert.equal(result.items[0].mergedMainHead, "ghi");
    assert.deepEqual(store.listRepositoryIntegrationRuns(1), [result]);
    assert.deepEqual(store.selectAll("PRAGMA foreign_key_check"), []);
  } finally {
    await store.close();
  }
});

test("durable Worktree execution creation is idempotent and repository-exclusive", async () => {
  const store = new CorptieStore({
    dbPath: ":memory:", configPath: "/unused-worktree-integration-config",
    manageProcessEnvironment: false
  });
  try {
    await store.initialize({ resolveDataPath: false });
    store.upsertGitWorkspaceSnapshot({
      observedAt: "2026-10-01T00:00:00.000Z",
      inventoryVersion: "inventory:1",
      repository: {
        id: "repository:jobs", commonGitDirCanonicalPath: "/repo/.git",
        discoveredAt: "2026-10-01T00:00:00.000Z", lastValidatedAt: "2026-10-01T00:00:00.000Z"
      },
      worktrees: []
    });
    const input = {
      repositoryId: "repository:jobs", planFingerprint: "plan:one", fingerprintVersion: 1,
      idempotencyKey: "confirm:one", startRequestFingerprint: "request:one",
      startRequestFingerprintVersion: 1, status: "queued", phase: "queued",
      confirmedAt: "2026-10-01T00:00:01.000Z",
      details: { plan: { items: [] }, audit: [] }
    };
    const created = store.createWorktreeIntegrationJobIdempotently(input);
    const repeated = store.createWorktreeIntegrationJobIdempotently(input);
    assert.equal(repeated.id, created.id);
    assert.equal(repeated.idempotencyKey, input.idempotencyKey);
    assert.equal(repeated.fingerprintVersion, 1);
    assert.equal(repeated.startRequestFingerprint, "request:one");
    assert.equal(repeated.startRequestFingerprintVersion, 1);
    assert.throws(() => store.createWorktreeIntegrationJobIdempotently({
      ...input, planFingerprint: "plan:different", startRequestFingerprint: "request:different"
    }), (error) => error.code === "IDEMPOTENCY_KEY_REUSED");
    assert.throws(() => store.createWorktreeIntegrationJobIdempotently({
      ...input, idempotencyKey: "confirm:two", planFingerprint: "plan:two",
      startRequestFingerprint: "request:two"
    }), (error) => error.code === "INTEGRATION_JOB_ACTIVE");

    store.updateWorktreeIntegrationJob(created.id, {
      status: "completed", phase: "completed", completedAt: "2026-10-01T00:00:02.000Z"
    });
    const next = store.createWorktreeIntegrationJobIdempotently({
      ...input, idempotencyKey: "confirm:two", planFingerprint: "plan:two",
      startRequestFingerprint: "request:two"
    });
    assert.notEqual(next.id, created.id);
    assert.equal(store.getWorktreeIntegrationJobByIdempotencyKey(
      "repository:jobs", "confirm:two"
    ).id, next.id);

    assert.throws(() => store.createWorktreeIntegrationJob({
      repositoryId: "repository:jobs", planFingerprint: "legacy:review",
      status: "awaiting_confirmation", details: { plan: { items: [] }, audit: [] }
    }), { code: "INTEGRATION_JOB_ACTIVE" });
    assert.throws(() => store.createWorktreeIntegrationJob({
      repositoryId: "repository:jobs", planFingerprint: "direct:active",
      status: "paused", details: { plan: { items: [] }, audit: [] }
    }), { code: "INTEGRATION_JOB_ACTIVE" });

    const review = store.updateWorktreeIntegrationJob(next.id, { status: "paused", phase: "awaiting_commit_policy_resolution" });
    const follow = worktreeId => store.createWorktreeIntegrationJob({
      repositoryId: input.repositoryId, planFingerprint: "follow:" + worktreeId, status: "queued",
      details: { automaticFollow: { worktreeId, revision: 1 }, plan: { operationType: "sync",
        sourceWorktreeIds: [worktreeId], items: [{ worktreeId }, { worktreeId: "main" }] } }
    });
    const first = follow("wt:a"), second = follow("wt:b");
    assert.throws(() => follow("wt:a"), { code: "INTEGRATION_JOB_ACTIVE" });
    assert.deepEqual(store.getLatestWorktreeIntegrationJob(input.repositoryId), review);
    assert.deepEqual(store.getLatestWorktreeIntegrationJob(input.repositoryId, "wt:a"), first);
    assert.deepEqual(store.getLatestWorktreeIntegrationJob(input.repositoryId, "wt:b"), second);
    assert.equal(store.findReplacementIntegrationJobId(input.repositoryId, review.id), null);
    // A manual conflict retry drops the grant, but still owns the same source.
    store.updateWorktreeIntegrationJob(first.id, { details: { ...first.details, automaticFollow: null } });
    assert.throws(() => follow("wt:a"), { code: "INTEGRATION_JOB_ACTIVE" });
    store.updateWorktreeIntegrationJob(first.id, { status: "completed" });
    store.retireWorktreeIntegrationJob(first.id);
    assert.deepEqual(store.getLatestWorktreeIntegrationJob(input.repositoryId, "wt:a"), review);
    assert.deepEqual(store.getWorktreeIntegrationJob(second.id), second);
  } finally {
    await store.close();
  }
});

test("active Worktree execution index migrates once and remains stable on restart", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "corptie-integration-index-migration-"));
  const dbPath = join(directory, "corptie.sqlite");
  let store = new CorptieStore({ dbPath, manageProcessEnvironment: false });
  try {
    await store.initialize({ resolveDataPath: false });
    store.db.run(
      "DELETE FROM data_migrations WHERE migration_id = ?",
      ["worktree-integration-current-slot-v1"]
    );
    store.db.run("DROP INDEX idx_worktree_integration_jobs_active");
    store.db.run(`CREATE UNIQUE INDEX idx_worktree_integration_jobs_active
      ON worktree_integration_jobs(repository_id)
      WHERE status = 'queued'`);
    prepareLegacySchemaFixture(store.db);
    store.db.run("PRAGMA user_version=13");
    await store.close();

    store = new CorptieStore({ dbPath, manageProcessEnvironment: false });
    await store.initialize({ resolveDataPath: false });
    const migrated = store.selectOne(
      "SELECT sql, rootpage FROM sqlite_master WHERE type = 'index' AND name = ?",
      ["idx_worktree_integration_jobs_active"]
    );
    assert.match(migrated.sql, /status NOT IN \('completed','canceled'\)/);
    assert.match(migrated.sql, /auto_follow_source_id/);
    assert.ok(store.selectOne(
      "SELECT migration_id FROM data_migrations WHERE migration_id = ?",
      ["worktree-integration-current-slot-v1"]
    ));
    const rootpage = migrated.rootpage;
    await store.close();

    store = new CorptieStore({ dbPath, manageProcessEnvironment: false });
    await store.initialize({ resolveDataPath: false });
    assert.equal(store.selectOne(
      "SELECT rootpage FROM sqlite_master WHERE type = 'index' AND name = ?",
      ["idx_worktree_integration_jobs_active"]
    ).rootpage, rootpage);
  } finally {
    await store.close().catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
});

test("migration removes duplicate and hidden historical Worktree jobs", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "corptie-integration-migration-"));
  const dbPath = join(directory, "corptie.sqlite");
  let store = new CorptieStore({ dbPath, manageProcessEnvironment: false });
  try {
    await store.initialize({ resolveDataPath: false });
    store.upsertGitWorkspaceSnapshot({
      observedAt: "2026-10-01T00:00:00.000Z",
      inventoryVersion: "inventory:duplicates",
      repository: {
        id: "repository:duplicates", commonGitDirCanonicalPath: "/duplicates/.git",
        discoveredAt: "2026-10-01T00:00:00.000Z", lastValidatedAt: "2026-10-01T00:00:00.000Z"
      },
      worktrees: []
    });
    store.db.run("DROP INDEX idx_worktree_integration_jobs_active");
    store.db.run("DELETE FROM data_migrations WHERE migration_id='worktree-integration-current-slot-v1'");
    for (const [id, status, date] of [
      ["job:old", "paused", "2026-10-01"], ["job:latest", "completed", "2026-10-03"],
      ["job:old-running", "running", "2026-09-30"]
    ]) {
      store.db.run(`INSERT INTO worktree_integration_jobs
        (id,repository_id,status,phase,plan_fingerprint,details_json,created_at,updated_at)
        VALUES (?,'repository:duplicates',?,?, 'test','{}',?,?)`, [id, status, status, date, date]);
    }
    store.db.run("UPDATE worktree_integration_jobs SET details_json=? WHERE id='job:old-running'",
      [JSON.stringify({ automaticFollow: { worktreeId: "wt:following", revision: 2 } })]);
    prepareLegacySchemaFixture(store.db);
    store.db.run("PRAGMA user_version=13");
    await store.close();

    store = new CorptieStore({ dbPath, manageProcessEnvironment: false });
    await store.initialize({ resolveDataPath: false });
    assert.deepEqual(store.listWorktreeIntegrationJobs("repository:duplicates").map(job => job.id), ["job:old-running"]);
    assert.equal(store.getLatestWorktreeIntegrationJob("repository:duplicates", "wt:following").id, "job:old-running");
    assert.equal(store.getLatestWorktreeIntegrationJob("repository:duplicates", "wt:other"), null);

    // A stopped repository must not resurrect a hidden paused job on upgrade.
    store.db.run("DELETE FROM worktree_integration_jobs WHERE id='job:old-running'");
    store.db.run("DROP INDEX idx_worktree_integration_jobs_active");
    store.db.run("DELETE FROM data_migrations WHERE migration_id='worktree-integration-current-slot-v1'");
    for (const [id, status, date] of [["job:old", "paused", "2026-10-01"], ["job:latest", "completed", "2026-10-03"]]) {
      store.db.run(`INSERT INTO worktree_integration_jobs
        (id,repository_id,status,phase,plan_fingerprint,details_json,created_at,updated_at)
        VALUES (?,'repository:duplicates',?,?, 'test','{}',?,?)`, [id, status, status, date, date]);
    }
    prepareLegacySchemaFixture(store.db);
    store.db.run("PRAGMA user_version=13");
    await store.close();

    store = new CorptieStore({ dbPath, manageProcessEnvironment: false });
    await store.initialize({ resolveDataPath: false });
    assert.deepEqual(store.listWorktreeIntegrationJobs("repository:duplicates"), []);
  } finally {
    await store.close().catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
});
