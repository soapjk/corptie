import assert from "node:assert/strict";
import test from "node:test";
import { RepositoryWorktreeInventory } from "../src/runtime/repositoryWorktreeInventory.mjs";

test("concurrent ID and list reads share a Git snapshot and need no registered checkout rows", async () => {
  let scans = 0;
  const inventory = new RepositoryWorktreeInventory(() => assert.fail("unexpected catalogue read"), async () => {
    scans++;
    return { repository: { id: "repo" }, inventoryVersion: "v1", worktrees: [{ worktreeId: "tree", path: "/repo", isMain: true }] };
  });
  inventory.register("repo", "/repo");
  const [row, rows] = await Promise.all([inventory.get("tree", "repo"), inventory.list("repo")]);
  assert.deepEqual(row, rows[0]);
  assert.equal(scans, 1);
  assert.equal(await inventory.get("unknown", "repo"), null);
  assert.equal(scans, 1);
});
