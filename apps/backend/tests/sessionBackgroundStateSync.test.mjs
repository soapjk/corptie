import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {clientStateForTest} from "./helpers/clientProjectionFixture.mjs";
import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

async function fixture(sessionCount = 1) {
  const directory = await mkdtemp(join(tmpdir(), "corptie-background-state-sync-"));
  const store = new CorptieStore({
    dbPath: join(directory, "corptie.sqlite"),
    configPath: join(directory, "config.json")
  });
  await store.initialize();
  for (let index = 0; index < sessionCount; index += 1) {
    store.upsertSession({
      id: `session:${index}`,
      title: `Session ${index}`,
      agent: "Agent",
      sessionKind: "assistantChat",
      provider: "codex-app-server",
      status: "complete"
    });
  }
  const snapshot = () => {
    const revisions = store.listSessionTimelineRevisions();
    return {
      sessions: store.listSessions().map((session) => ({
        ...session,
        timelineRevision: revisions.get(session.id) ?? 0
      }))
    };
  };
  return {
    directory,
    store,
    sync: clientStateForTest(store)
  };
}

async function cleanup(fixtureValue) {
  await fixtureValue.store.close();
  await rm(fixtureValue.directory, { recursive: true, force: true });
}

test("every background Session status transition is revisioned without a detail read", async () => {
  const f = await fixture();
  try {
    let clientRevision = (await f.sync.snapshot()).revision;
    for (const status of ["running", "complete", "failed", "cancelled", "blocked"]) {
      const current = f.store.getSession("session:0");
      f.store.upsertSession({ ...current, status, updatedAt: new Date().toISOString() });

      const changes = (await f.sync.changesAfter(clientRevision));
      assert.equal(changes.snapshotRequired, false);
      assert.equal(changes.baseRevision, clientRevision);
      assert.equal(changes.upserts.sessions.length, 1);
      assert.equal(changes.upserts.sessions[0].id, "session:0");
      assert.equal(changes.upserts.sessions[0].status, status);
      clientRevision = changes.revision;
    }
  } finally {
    await cleanup(f);
  }
});

test("a Session tombstone is projected as a client deletion", async () => {
  const f = await fixture();
  try {
    const clientRevision = (await f.sync.snapshot()).revision;

    assert.equal(f.store.deleteSession("session:0"), true);

    const changes = (await f.sync.changesAfter(clientRevision));
    assert.equal(changes.snapshotRequired, false);
    assert.deepEqual(changes.upserts.sessions, []);
    assert.deepEqual(changes.deletes.sessions, ["session:0"]);
    assert.deepEqual((await f.sync.snapshot()).state.sessions, []);
  } finally {
    await cleanup(f);
  }
});

test("multiple unopened Sessions publish independent timeline cursors without dirtying control-plane state", async () => {
  const f = await fixture(24);
  try {
    const clientRevision = (await f.sync.snapshot()).revision;
    const timelineChanges = [];
    f.store.setTimelineDirtyListener((change) => timelineChanges.push(change));
    for (let index = 0; index < 24; index += 1) {
      f.store.upsertTimelineItemProjection(`session:${index}`, {
        id: `message:${index}`,
        turnId: `turn:${index}`,
        turnStatus: "completed",
        type: "agentMessage",
        title: "Agent",
        text: `answer ${index}`,
        createdAt: `2026-08-24T00:00:${String(index).padStart(2, "0")}.000Z`
      });
    }

    assert.equal(f.store.stateRevision(), clientRevision);
    assert.equal((await f.sync.changesAfter(clientRevision)).upserts.sessions.length, 0);
    assert.equal(timelineChanges.length, 24);
    assert.deepEqual(timelineChanges.map((change) => change.revision), Array(24).fill(1));
    for (let index = 0; index < 24; index += 1) {
      const delta = f.store.sessionTimelineChangesAfter(`session:${index}`, 0);
      assert.equal(delta.snapshotRequired, false);
      assert.equal(delta.changes[0].item.text, `answer ${index}`);
    }
  } finally {
    await cleanup(f);
  }
});

test("persisting an unchanged Session order performs no writes or revisions", async () => {
  const f = await fixture(24);
  try {
    const ids = f.store.listSessions({ archived: false }).map((session) => session.id);
    f.store.reorderSessions(ids);
    const revisionAfterFirstOrder = f.store.stateRevision();
    const changesAfterFirstOrder = f.store.stateChangesAfter(revisionAfterFirstOrder);

    f.store.reorderSessions(ids);

    assert.equal(f.store.stateRevision(), revisionAfterFirstOrder);
    assert.deepEqual(f.store.stateChangesAfter(revisionAfterFirstOrder), changesAfterFirstOrder);
  } finally {
    await cleanup(f);
  }
});

test("re-running Store migrations is revision-idempotent for Session and Agent projections", async () => {
  const f = await fixture(24);
  try {
    const revision = f.store.stateRevision();

    f.store.migrate();

    assert.equal(f.store.stateRevision(), revision);
    assert.deepEqual(f.store.stateChangesAfter(revision), []);
  } finally {
    await cleanup(f);
  }
});

test("turn-only transitions reach the Session stream and late writes cannot revive an older turn", async () => {
  const f = await fixture();
  try {
    const sessionId = "session:0";
    let revision = (await f.sync.snapshot()).revision;
    function write(turnId, executionStatus, second) {
      const at = new Date(second * 1000).toISOString();
      f.store.upsertSessionTurn({ sessionId, bindingId: "binding", routingVersion: 1, turnId,
        executionStatus, updatedAt: at, startedAt: executionStatus === "running" ? at : null,
        endedAt: executionStatus === "running" ? null : at });
    }
    async function expectStatus(status) {
      const changes = await f.sync.changesAfter(revision);
      assert.deepEqual(changes.upserts.sessions.map(s => [s.id, s.executionStatus]), [[sessionId, status]]);
      revision = changes.revision;
    }
    write("first", "running", 1);
    await expectStatus("running");
    write("first", "completed", 2);
    await expectStatus("completed");
    write("second", "running", 3);
    await expectStatus("running");
    write("second", "running", 4);
    assert.equal(f.store.stateRevision(), revision);
    write("second", "failed", 5);
    await expectStatus("failed");
    write("first", "completed", 6);
    assert.equal(f.store.stateRevision(), revision);
    assert.equal(f.store.getSession(sessionId).executionStatus, "failed");
  } finally {
    await cleanup(f);
  }
});
