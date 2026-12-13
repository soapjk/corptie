import { DatabaseSync } from "node:sqlite";
import { artifactSchemaSql } from "../src/store/migrations/artifactSchemaSql.mjs";
import { ArtifactReferenceAuthorizer } from "../src/application/artifactAuthorization.mjs";
import { ArtifactRepository } from "../src/store/repositories/artifactRepository.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";

test("Artifact read reservations retain limits and roll back with the owning Store", async () => {
  const store = new CorptieStore({
    dbPath: ":memory:", configPath: "/unused-artifact-repository-config",
    manageProcessEnvironment: false
  });
  try {
    await store.initialize({ resolveDataPath: false });
    const input = {
      logicalSessionId: "logical:test", providerBindingId: "binding:test",
      turnExecutionId: "turn:test", byteLength: 4, uniqueBytesLimit: 8,
      uniquePagesLimit: 2, updatedAt: "2026-01-01T00:00:00.000Z"
    };
    const read = () => store.getArtifactTurnReadUsage(
      input.logicalSessionId, input.providerBindingId, input.turnExecutionId
    );
    let notifications = 0;
    store.setStateDirtyListener(() => { notifications += 1; });
    const failure = new Error("injected rollback");
    assert.throws(() => store.runInTransaction(() => {
      assert.equal(store.reserveArtifactTurnRead(input).uniqueBytes, 4);
      assert.equal(notifications, 0);
      throw failure;
    }), error => error === failure);
    assert.equal(read(), null);
    assert.equal(notifications, 0);
    store.runInTransaction(() => {
      assert.equal(store.reserveArtifactTurnRead(input).resourceVersion, 1);
      assert.equal(store.reserveArtifactTurnRead(input).uniquePages, 2);
    });
    assert.equal(notifications, 1);
    assert.equal(store.reserveArtifactTurnRead(input), null);
    assert.equal(read().uniqueBytes, 8);
    assert.equal(read().resourceVersion, 2);
    const adjusted = store.adjustArtifactTurnReadReservation({
      ...input, byteDelta: -4, pageDelta: -1
    });
    assert.equal(adjusted.uniqueBytes, 4);
    assert.equal(store.reserveArtifactTurnRead(input).uniqueBytes, 8);
  } finally {
    await store.close();
  }
});

test("required context references exclude optional and revoked rows before projection", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE artifact_references(reference_id TEXT, task_id TEXT, required INTEGER, authorized_at TEXT, revoked_at TEXT)");
    const add = db.prepare("INSERT INTO artifact_references VALUES (?,?,?,?,?)");
    add.run("needed", "task:one", 1, "now", null);
    add.run("optional", "task:one", 0, "now", null);
    add.run("revoked", "task:one", 1, "now", "then");
    add.run("foreign", "task:other", 1, "now", null);
    const repo = new ArtifactRepository({ selectAll: (sql, args) => db.prepare(sql).all(...args) });
    assert.deepEqual(repo.listArtifactReferences({ taskId: "task:one", requiredOnly: true }).map(r => r.referenceId), ["needed"]);
    assert.equal(repo.listArtifactReferences({ taskId: "task:one" }).length, 2);
  } finally { db.close(); }
});


test("body authorization joins exact reference and version in one read without writes", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys=OFF; CREATE TABLE projects(id TEXT PRIMARY KEY); CREATE TABLE tasks(id TEXT PRIMARY KEY)");
    db.exec(artifactSchemaSql.split("CREATE TABLE IF NOT EXISTS task_file_references")[0]);
    db.exec(`INSERT INTO artifacts(artifact_id,project_id,title,visibility,created_by_actor_id,created_at,updated_at)
      VALUES('a','p','Image','project_private','actor','now','now');
      INSERT INTO artifact_versions(artifact_id,version,byte_length,created_by_actor_id,created_at)
      VALUES('a',1,4,'actor','now');
      INSERT INTO artifact_references(reference_id,artifact_id,project_id,relation,version_policy,pinned_version,authorized_by_actor_id,authorized_at)
      VALUES('r','a','p','handoff','fixed',1,'actor','now')`);
    let reads = 0;
    const repository = new ArtifactRepository({ selectOne(sql, args) {
      reads++;
      return db.prepare(sql).get(...args);
    } });
    const authorizer = new ArtifactReferenceAuthorizer({ store: repository });
    const request = { artifactId: "a", referenceId: "r", version: 1 };
    const context = { kind: "local_user", projectId: "p" };
    const changes = db.prepare("SELECT total_changes() AS count").get().count;
    assert.equal(authorizer.authorize(context, request).version.byteLength, 4);
    assert.equal(reads, 1);
    assert.equal(db.prepare("SELECT total_changes() AS count").get().count, changes);
    for (const projectId of [undefined, "another-project"])
      assert.throws(() => authorizer.authorize({ ...context, projectId }, request), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    assert.throws(() => authorizer.authorize(context, { ...request, version: 2 }), { code: "ARTIFACT_VERSION_NOT_PINNED" });
    assert.throws(() => authorizer.authorize(context, { ...request, referenceId: "foreign" }), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
    db.exec("UPDATE artifact_references SET revoked_at='later' WHERE reference_id='r'");
    assert.throws(() => authorizer.authorize(context, request), { code: "ARTIFACT_NOT_FOUND_OR_FORBIDDEN" });
  } finally { db.close(); }
});
