import assert from "node:assert/strict";
import test from "node:test";
import { assertWorkspaceRouteUsable } from "../src/runtime/workspaceRouteGuard.mjs";

const worktree = {
  worktreeId: "worktree:one",
  availability: "available"
};

function route(overrides = {}) {
  return {
    logicalSessionId: "logical:one",
    activeThreadId: "thread:active",
    activeWorkspaceId: "worktree:one",
    repositoryId: "repository:one",
    routingVersion: 3,
    activeBinding: { boundCwd: "/repo/worktree" },
    ...overrides
  };
}

test("accepts a live active worktree and returns routing metadata", async () => {
  const result = await assertWorkspaceRouteUsable({
    store: { getGitWorktree: () => worktree },
    logicalSession: route(),
    providerThreadId: "thread:active",
    inspectWorkspace: async () => ({
      repositoryId: "repository:one",
      worktreeId: "worktree:one",
      canonicalPath: "/repo/worktree"
    })
  });

  assert.deepEqual(result, {
    cwd: "/repo/worktree",
    logicalSessionId: "logical:one",
    providerThreadId: "thread:active",
    worktreeId: "worktree:one",
    routingVersion: 3
  });
});

test("rejects an inactive provider thread", async () => {
  await assert.rejects(
    () => assertWorkspaceRouteUsable({
      store: { getGitWorktree: () => worktree },
      logicalSession: route(),
      providerThreadId: "thread:old"
    }),
    (error) => error.code === "STALE_WORKSPACE_ROUTE" && error.statusCode === 409
  );
});

test("allows read-only review against a validated historical worktree route", async () => {
  const result = await assertWorkspaceRouteUsable({
    store: {
      getProviderThreadBinding: () => ({
        providerThreadId: "thread:old",
        logicalSessionId: "logical:one",
        worktreeId: "worktree:old",
        boundCwd: "/repo/old",
        routingVersion: 2,
        state: "superseded"
      }),
      getGitWorktree: (id) => id === "worktree:old"
        ? { worktreeId: id, repositoryId: "repository:one", availability: "available" }
        : worktree
    },
    logicalSession: route(),
    providerThreadId: "thread:old",
    allowHistorical: true,
    inspectWorkspace: async () => ({
      repositoryId: "repository:one",
      worktreeId: "worktree:old",
      canonicalPath: "/repo/old"
    })
  });

  assert.equal(result.historical, true);
  assert.equal(result.routingVersion, 2);
  assert.equal(result.cwd, "/repo/old");
});

test("rejects missing and invalidated worktrees", async () => {
  for (const unavailable of [null, { ...worktree, availability: "missing" }]) {
    await assert.rejects(
      () => assertWorkspaceRouteUsable({
        store: { getGitWorktree: () => unavailable },
        logicalSession: route()
      }),
      (error) => error.code === "WORKSPACE_UNAVAILABLE"
    );
  }
});

test("rejects a path that resolves to a different worktree identity", async () => {
  await assert.rejects(
    () => assertWorkspaceRouteUsable({
      store: { getGitWorktree: () => worktree },
      logicalSession: route(),
      inspectWorkspace: async () => ({
        repositoryId: "repository:one",
        worktreeId: "worktree:replacement",
        canonicalPath: "/repo/worktree"
      })
    }),
    (error) => error.code === "WORKSPACE_IDENTITY_CHANGED"
  );
});

test("rejects a deleted active worktree even when the cached inventory is available", async () => {
  await assert.rejects(
    () => assertWorkspaceRouteUsable({
      store: { getGitWorktree: () => worktree },
      logicalSession: route(),
      inspectWorkspace: async () => {
        throw new Error("ENOENT");
      }
    }),
    (error) => error.code === "WORKSPACE_UNAVAILABLE"
  );
});

test("retries transient workspace inspection before accepting the active route", async () => {
  let inspections = 0;
  const waits = [];
  const result = await assertWorkspaceRouteUsable({
    store: { getGitWorktree: () => worktree },
    logicalSession: route(),
    providerThreadId: "thread:active",
    inspectWorkspace: async () => {
      inspections += 1;
      if (inspections < 3) throw Object.assign(new Error("spawn temporarily unavailable"), { code: "EAGAIN" });
      return {
        repositoryId: "repository:one",
        worktreeId: "worktree:one",
        canonicalPath: "/repo/worktree"
      };
    },
    wait: async (milliseconds) => waits.push(milliseconds)
  });

  assert.equal(result.cwd, "/repo/worktree");
  assert.equal(inspections, 3);
  assert.deepEqual(waits, [50, 100]);
});

test("preserves retryability when transient workspace inspection is exhausted", async () => {
  let inspections = 0;
  await assert.rejects(
    () => assertWorkspaceRouteUsable({
      store: { getGitWorktree: () => worktree },
      logicalSession: route(),
      providerThreadId: "thread:active",
      inspectWorkspace: async () => {
        inspections += 1;
        throw Object.assign(new Error("file table temporarily full"), { code: "EMFILE" });
      },
      wait: async () => {}
    }),
    (error) => error.code === "WORKSPACE_INSPECTION_TRANSIENT"
      && error.retryable === true
      && error.cause?.code === "EMFILE"
  );
  assert.equal(inspections, 3);
});

test("reports descriptor exhaustion as retryable infrastructure failure instead of a missing worktree", async () => {
  for (const code of ["EBADF", "EMFILE", "ENFILE"]) {
    await assert.rejects(
      () => assertWorkspaceRouteUsable({
        store: { getGitWorktree: () => worktree },
        logicalSession: route(),
        providerThreadId: "thread:active",
        inspectWorkspace: async () => {
          throw Object.assign(new Error(`spawn ${code}`), { code });
        },
        workspaceInspectionRetries: 0
      }),
      (error) => error.code === "WORKSPACE_INSPECTION_TRANSIENT"
        && error.retryable === true
        && error.cause?.code === code
        && !error.message.includes("missing")
    );
  }
});

test("awaits asynchronous database ports when no snapshot is supplied", async () => {
  const result = await assertWorkspaceRouteUsable({
    store: { async getGitWorktree() { await Promise.resolve(); return worktree; } },
    logicalSession: route(), providerThreadId: "thread:active",
    inspectWorkspace: async () => ({ repositoryId: "repository:one", worktreeId: "worktree:one", canonicalPath: "/repo/worktree" })
  });
  assert.equal(result.cwd, "/repo/worktree");
});

test("resolved snapshots avoid additional database reads, including historical bindings", async () => {
  const store = new Proxy({}, { get() { assert.fail("snapshot route guard must not consult a Store"); } });
  const result = await assertWorkspaceRouteUsable({ store,
    logicalSession: route(), providerThreadId: "thread:old", allowHistorical: true,
    historicalBinding: { providerThreadId: "thread:old", logicalSessionId: "logical:one", state: "superseded",
      boundCwd: "/repo/old", worktreeId: "worktree:old", routingVersion: 2 },
    worktree: { worktreeId: "worktree:old", repositoryId: "repository:one", availability: "available" },
    inspectWorkspace: async () => ({ repositoryId: "repository:one", worktreeId: "worktree:old", canonicalPath: "/repo/old" })
  });
  assert.equal(result.historical, true);
  assert.equal(result.cwd, "/repo/old");
});

test("explicit missing or unresolved snapshots cannot silently fall back to the Store", async () => {
  const store = new Proxy({}, { get() { assert.fail("must not fall back to a different snapshot"); } });
  await assert.rejects(assertWorkspaceRouteUsable({ store, logicalSession: route(), worktree: null }), { code: "WORKSPACE_UNAVAILABLE" });
  await assert.rejects(assertWorkspaceRouteUsable({ store, logicalSession: route(), worktree: Promise.resolve(worktree) }), TypeError);
});
