import assert from "node:assert/strict";
import test from "node:test";
import { createRepositoryWorktreeOperations } from "../src/application/repositoryWorktreeOperations.mjs";

function fixture() {
  const calls = [];
  const session = { id: "session:one", status: "idle" };
  const source = {
    worktreeId: "tree:one", isMain: false, availability: "available",
    sessions: [{ sessionId: session.id, logicalSessionId: "logical:one" }]
  };
  const record = (name) => async (input) => { calls.push([name, input]); return { ok: true }; };
  const operations = createRepositoryWorktreeOperations({
    deleteSession: record("erase"),
    store: {
      getLogicalSessionByLegacySessionId: () => ({
        logicalSessionId: "logical:one", activeBinding: { boundCwd: "/worktree" }
      }),
      getSession: () => session,
      retireRepositoryWorktreeSessions: async (worktreeId, bindings, reason) => {
        calls.push(["retire", worktreeId, bindings, reason]);
        return bindings.map(row => row.sessionId);
      }
    },
    gitWorkspaces: {
      repositoryStatus: async () => ({ repositoryId: "repository:one", mainPath: "/main", worktrees: [source] }),
      mergeWorktreeIntoMain: record("merge"),
      synchronizeWorktreeWithMain: record("synchronize"),
      removeMergedWorktree: record("remove")
    },
    projectToolsets: { inspect: async () => ({ configured: true }) },
    resolveRepositoryCommitProtection: record("protect"),
    commitMessageForRepositoryWorktree: async () => "Commit task",
    rebuildAndRestartRepositoryService: record("restart"),
    emitEvent: (type, payload, options) => calls.push(["event", type, payload, options])
  });
  return { calls, session, source, operations };
}

test("rejects empty or conflicting operation selections before mutation", async () => {
  const f = fixture();
  await assert.rejects(f.operations.operateRepositoryWorktree("session:one", "tree:one", {}), /Select at least one/);
  await assert.rejects(f.operations.operateRepositoryWorktree("session:one", "tree:one", {
    deleteWorktree: true, mergeIntoMain: true
  }), /cannot be combined/);
  assert.deepEqual(f.calls, []);
});

test("worktree completion requires session deletion confirmation and refuses busy sessions", async () => {
  const f = fixture();
  await assert.rejects(f.operations.completeRepositoryWorktree("session:one", "tree:one"), /requires confirmation/);
  f.session.status = "running";
  await assert.rejects(f.operations.completeRepositoryWorktree("session:one", "tree:one", {
    deleteSessions: true
  }), { code: "SESSION_BUSY" });
  assert.deepEqual(f.calls, []);
});

test("completion preserves protection, merge, cleanup, session retirement and restart order", async () => {
  const f = fixture();
  const result = await f.operations.completeRepositoryWorktree("session:one", "tree:one", {
    deleteSessions: true
  });
  assert.deepEqual(f.calls.map((call) => call[0]), [
    "protect", "merge", "remove", "retire", "erase", "restart", "event"
  ]);
  assert.deepEqual(result.deletedSessionIds, ["session:one"]);
  assert.equal(f.calls[2][1].safeOnly, true);
  assert.deepEqual(f.calls[2][1].ignoreLogicalSessionIds, ["logical:one"]);
  assert.deepEqual(f.calls[3], ["retire", f.source.worktreeId, f.source.sessions, "worktreeCompleted"]);
  assert.deepEqual(f.calls[4], ["erase", "session:one"]);
  assert.equal(f.calls[6][1], "RepositoryWorktreeCompleted");
});

test("deleting associated sessions without a merge waits for permanent deletion", async () => {
  const f = fixture();
  await f.operations.operateRepositoryWorktree("session:one", "tree:one", { deleteSessions: true });
  assert.deepEqual(f.calls.map(call => call[0]), ["retire", "erase", "event"]);
});

test("synchronizing alone does not merge, delete sessions, remove worktrees or restart", async () => {
  const f = fixture();
  const result = await f.operations.operateRepositoryWorktree("session:one", "tree:one", {
    synchronizeWithMain: true
  });
  assert.deepEqual(f.calls.map((call) => call[0]), ["synchronize", "event"]);
  assert.deepEqual(result.deletedSessionIds, []);
  assert.equal(result.cleanup, null);
  assert.equal(result.restart, null);
  assert.equal(result.merge, null);
});
