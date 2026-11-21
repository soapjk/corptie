import assert from "node:assert/strict";
import test from "node:test";
import { WorkspaceRoutePreparationCache } from "../src/runtime/workspaceRoutePreparationCache.mjs";

function logical(overrides = {}) {
  return {
    logicalSessionId: "logical:one",
    activeThreadId: "thread:one",
    routingVersion: 3,
    repositoryId: "repository:one",
    activeWorkspaceId: "worktree:one",
    activeBinding: { boundCwd: "/tmp/one" },
    ...overrides
  };
}

function worktree(worktreeOverrides = {}) {
  return {
      worktreeId: "worktree:one",
      availability: "available",
      canonicalPath: "/tmp/one",
      inventoryVersion: "inventory:one",
      ...worktreeOverrides
  };
}

test("workspace route preparation cache reuses a valid versioned route", async () => {
  let now = 1_000;
  let calls = 0;
  const cache = new WorkspaceRoutePreparationCache({ ttlMs: 100, now: () => now });
  const input = {
    worktree: worktree(),
    logicalSession: logical(),
    providerThreadId: "thread:one",
    resolve: async () => ({ cwd: "/tmp/one", call: ++calls })
  };

  const first = await cache.resolve(input);
  const second = await cache.resolve(input);
  assert.equal(first.cacheHit, false);
  assert.equal(second.cacheHit, true);
  assert.equal(second.route.call, 1);

  now += 101;
  const expired = await cache.resolve(input);
  assert.equal(expired.cacheHit, false);
  assert.equal(expired.route.call, 2);
});

test("workspace route preparation cache invalidates when route or inventory changes", async () => {
  let calls = 0;
  const cache = new WorkspaceRoutePreparationCache();
  const resolve = async () => ({ call: ++calls });

  await cache.resolve({ worktree: worktree(), logicalSession: logical(), providerThreadId: "thread:one", resolve });
  const rerouted = await cache.resolve({
    worktree: worktree(),
    logicalSession: logical({ routingVersion: 4 }),
    providerThreadId: "thread:one",
    resolve
  });
  const refreshedInventory = await cache.resolve({
    worktree: worktree({ inventoryVersion: "inventory:two" }),
    logicalSession: logical({ routingVersion: 4 }),
    providerThreadId: "thread:one",
    resolve
  });

  assert.equal(rerouted.cacheHit, false);
  assert.equal(refreshedInventory.cacheHit, false);
  assert.equal(calls, 3);
});

test("workspace route preparation cache ignores observation timestamps when identity is unchanged", async () => {
  let calls = 0;
  const cache = new WorkspaceRoutePreparationCache();
  const first = {
    worktree: worktree({ observedAt: "2026-08-22T10:00:00.000Z" }),
    logicalSession: logical(),
    providerThreadId: "thread:one",
    resolve: async () => ({ call: ++calls })
  };
  await cache.resolve(first);
  const observedAgain = await cache.resolve({
    ...first,
    worktree: worktree({ observedAt: "2026-08-22T10:00:05.000Z" })
  });

  assert.equal(observedAgain.cacheHit, true);
  assert.equal(calls, 1);
});

test("workspace route preparation cache coalesces concurrent validation", async () => {
  let release;
  let calls = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  const cache = new WorkspaceRoutePreparationCache();
  const input = {
    worktree: worktree(),
    logicalSession: logical(),
    providerThreadId: "thread:one",
    resolve: async () => {
      calls += 1;
      await gate;
      return { cwd: "/tmp/one" };
    }
  };

  const first = cache.resolve(input);
  const second = cache.resolve(input);
  release();
  const [, coalesced] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.equal(coalesced.cacheHit, true);
  assert.equal(coalesced.coalesced, true);
});

for (const all of [false, true]) {
  test(`invalidating ${all ? "all routes" : "one route"} rejects old in-flight results and preserves replacement`, async () => {
    const cache = new WorkspaceRoutePreparationCache();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const input = { logicalSession: logical(), providerThreadId: "thread:one", worktree: worktree(),
      resolve: () => gate };
    const old = assert.rejects(cache.resolve(input), { code: "STALE_WORKSPACE_ROUTE" });
    const coalesced = assert.rejects(cache.resolve(input), { code: "STALE_WORKSPACE_ROUTE" });
    cache.invalidate(all ? null : "logical:one");
    const replacement = await cache.resolve({ ...input, resolve: async () => ({ cwd: "/tmp/replacement" }) });
    release({ cwd: "/tmp/stale" });
    await Promise.all([old, coalesced]);
    assert.equal(replacement.cacheHit, false);
    assert.equal((await cache.resolve(input)).route.cwd, "/tmp/replacement");
    assert.equal(cache.inFlight.size, 0);
  });
}

test("a newer inventory snapshot cannot be evicted by an older validation finishing late", async () => {
  const cache = new WorkspaceRoutePreparationCache();
  let release;
  const old = assert.rejects(cache.resolve({ logicalSession: logical(), worktree: worktree(),
    resolve: () => new Promise(resolve => { release = resolve; }) }), { code: "STALE_WORKSPACE_ROUTE" });
  await Promise.resolve();
  const next = { logicalSession: logical(), worktree: worktree({ inventoryVersion: "next" }),
    resolve: async () => ({ version: "next" }) };
  await cache.resolve(next);
  release({ version: "old" });
  await old;
  assert.equal((await cache.resolve(next)).cacheHit, true);
  assert.equal(cache.entries.size, 1);
});

test("cache rejects unresolved snapshots and never consults a Store", async () => {
  const cache = new WorkspaceRoutePreparationCache();
  const store = { getGitWorktree() { assert.fail("cache must not perform database reads"); } };
  const input = { store, logicalSession: logical(), resolve: async () => ({}) };
  await assert.rejects(cache.resolve(input), TypeError);
  await assert.rejects(cache.resolve({ ...input, worktree: Promise.resolve(worktree()) }), TypeError);
  await cache.resolve({ ...input, worktree: worktree() });
});

test("resolver failures clear in-flight state and allow later validation", async () => {
  const cache = new WorkspaceRoutePreparationCache();
  const input = { logicalSession: logical(), worktree: worktree(), resolve: async () => { throw new Error("inspection failed"); } };
  await assert.rejects(cache.resolve(input), /inspection failed/);
  assert.equal(cache.inFlight.size, 0);
  assert.equal((await cache.resolve({ ...input, resolve: async () => ({}) })).cacheHit, false);
});
