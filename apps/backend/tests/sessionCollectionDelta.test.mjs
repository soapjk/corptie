import test from "node:test";
import assert from "node:assert/strict";
import {
  createSessionCollectionPatch,
  SessionCollectionRevisionBuffer,
  sessionCollectionPatchIsEmpty
} from "../src/utils/sessionCollectionDelta.mjs";

const session = (id, overrides = {}) => ({
  id,
  title: id,
  summary: "ready",
  status: "ready",
  updatedAt: "2026-08-12T00:00:00.000Z",
  external: { provider: "test-provider", cwd: `/tmp/${id}` },
  ...overrides
});

test("content-only patch does not publish an ordered id replacement", () => {
  const patch = createSessionCollectionPatch(
    [session("a"), session("b")],
    [session("a", { summary: "working" }), session("b")],
    { baseRevision: 4, revision: 5 }
  );
  assert.equal(patch.orderedIds, null);
  assert.deepEqual(patch.updated.map((item) => item.sessionId), ["a"]);
  assert.ok(patch.updated[0].changedFields.includes("summary"));
});

test("execution activity alone changes order while progress and metadata do not", () => {
  const row = session("a", { sortAt: "2026-08-20T01:00:00Z" });
  const fields = changes => createSessionCollectionPatch([row], [{ ...row, ...changes }],
    { baseRevision: 1, revision: 2 }).updated[0].changedFields;
  assert.deepEqual(fields({ sortAt: "2026-08-20T01:01:00Z" }), ["ordering"]);
  assert.ok(!fields({ progress: 0.5, updatedAt: "2026-08-20T02:00:00Z" }).includes("ordering"));
});

test("last message timestamp changes invalidate Session list ordering", () => {
  const patch = createSessionCollectionPatch(
    [session("a", { lastMessageAt: "2026-08-20T01:00:00Z" })],
    [session("a", { lastMessageAt: "2026-08-20T02:00:00Z" })],
    { baseRevision: 5, revision: 6 }
  );

  assert.ok(patch.updated[0].changedFields.includes("ordering"));
});

test("read receipt cursor changes invalidate unread grouping metadata", () => {
  const patch = createSessionCollectionPatch(
    [session("a", { lastAgentMessageSequence: 4, lastReadMessageSequence: 1 })],
    [session("a", { lastAgentMessageSequence: 4, lastReadMessageSequence: 4 })],
    { baseRevision: 6, revision: 7 }
  );

  assert.ok(patch.updated[0].changedFields.includes("metadata"));
  assert.ok(!patch.updated[0].changedFields.includes("ordering"));
});

test("structural patch carries canonical order, insertions and removals", () => {
  const patch = createSessionCollectionPatch(
    [session("a"), session("b")],
    [session("b"), session("c")],
    { baseRevision: 7, revision: 8 }
  );
  assert.deepEqual(patch.orderedIds, ["b", "c"]);
  assert.deepEqual(patch.removedIds, ["a"]);
  assert.deepEqual(patch.inserted.map((item) => item.session.id), ["c"]);
});

test("revision buffer replays contiguous patches and snapshots stale cursors", () => {
  const buffer = new SessionCollectionRevisionBuffer({ historyLimit: 2 });
  buffer.update([session("a")]);
  buffer.update([session("a", { status: "running" })]);
  buffer.update([session("a", { status: "completed" })]);

  assert.deepEqual(buffer.framesAfter(2).map((frame) => frame.name), ["session-collection-patch"]);
  assert.deepEqual(buffer.framesAfter(0).map((frame) => frame.name), ["session-collection-snapshot"]);
  assert.equal(sessionCollectionPatchIsEmpty(createSessionCollectionPatch(
    buffer.sessions,
    buffer.sessions,
    { baseRevision: 3, revision: 4 }
  )), true);
});

test("revision buffer is isolated from Provider-owned mutable session objects", () => {
  const source = session("mutable");
  const buffer = new SessionCollectionRevisionBuffer();
  buffer.update([source]);
  source.summary = "changed in place";
  const patch = buffer.update([source]);
  assert.equal(patch.updated[0].session.summary, "changed in place");
  assert.ok(patch.updated[0].changedFields.includes("summary"));
});
