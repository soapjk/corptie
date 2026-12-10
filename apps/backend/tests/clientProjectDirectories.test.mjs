import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browseProjectDirectory, projectDirectoryRoots, resolveProjectDirectory, saveProjectDirectoryRoots } from "../src/application/clientProjectDirectories.mjs";

test("browse and select an unregistered directory within the host's configured root", async t => {
  const base = await mkdtemp(join(tmpdir(), "corptie-project-picker-"));
  const root = join(base, "projects");
  const repo = join(root, "repo");
  await mkdir(repo, { recursive: true });
  await writeFile(join(root, "file"), "");
  await symlink(base, join(root, "outside"));
  const previous = process.env.CORPTIE_PROJECT_DIRECTORY_ROOT;
  t.after(async () => {
    if (previous === undefined) delete process.env.CORPTIE_PROJECT_DIRECTORY_ROOT;
    else process.env.CORPTIE_PROJECT_DIRECTORY_ROOT = previous;
    await rm(base, { recursive: true, force: true });
  });
  delete process.env.CORPTIE_PROJECT_DIRECTORY_ROOT;
  assert.deepEqual(await projectDirectoryRoots(), [homedir()]);
  const values = new Map();
  const store = { getRuntimeState: key => values.get(key), setRuntimeState: (key, value) => values.set(key, value) };
  await saveProjectDirectoryRoots(store, [repo, root, repo], () => {});
  assert.deepEqual(await projectDirectoryRoots(store), [repo, root]);
  assert.equal((await browseProjectDirectory(undefined, store)).path, repo);
  await assert.rejects(saveProjectDirectoryRoots(store, [base], () => { throw new Error("revoked"); }));
  assert.deepEqual(await projectDirectoryRoots(store), [repo, root]);
  process.env.CORPTIE_PROJECT_DIRECTORY_ROOT = root;
  assert.deepEqual(await browseProjectDirectory(), { schemaVersion: 1, path: root, parent: null, directories: ["repo"] });
  assert.deepEqual(await resolveProjectDirectory(repo), { path: repo, parent: root });
  await assert.rejects(resolveProjectDirectory(join(root, "outside")), { code: "DIRECTORY_OUTSIDE_ROOT" });
  await assert.rejects(resolveProjectDirectory(join(root, "file")), { code: "INVALID_DIRECTORY" });
});
