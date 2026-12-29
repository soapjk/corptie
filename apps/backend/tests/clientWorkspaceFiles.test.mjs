import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, mkdir, writeFile, link, realpath, rm, symlink, truncate } from "node:fs/promises";
import { canReadWorkspaceFiles, workspaceFiles } from "../src/application/clientWorkspaceFiles.mjs";
import { ClientDeviceGateway } from "../src/application/clientDeviceGateway.mjs";
import { workspacePath } from "../src/application/hostWorkspaceRelay.mjs";

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "workspace-files-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "tree");
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "demo.swift"), "let name = \"示例\"");
  const scope = { root, bindingId: "first", sessionId: "session", worktreeId: "tree" };
  const get = input => workspaceFiles(input, async () => scope);
  return { root, dir, scope, get };
}

test("workspace files only list the current level, with an opaque session binding and bounded pages", async t => {
  const { get, root, scope } = await fixture(t);
  const { entries, binding } = await get({ action: "list", path: "" });
  assert.deepEqual(entries, [{ name: "src", directory: true }]);
  assert.ok(!binding.includes(root));
  const file = { action: "read", binding, path: "src/demo.swift" };
  const read = await get(file);
  assert.equal(Buffer.from(read.dataBase64, "base64").toString(), "let name = \"示例\"");
  assert.equal(read.mimeType, "text/plain");
  await writeFile(join(root, "src", "empty.txt"), "");
  assert.equal((await get({ ...file, path: "src/empty.txt" })).dataBase64, "");
  for (let i = 0; i < 130; ++i) await writeFile(join(root, "src", i + ".txt"), "");
  const request = { action: "list", path: "src", binding };
  const first = await get(request);
  assert.equal(first.entries.length, 128);
  const next = await get({ ...request, cursor: first.nextCursor });
  assert.equal(next.nextCursor, null);
  assert.equal(new Set([...first.entries, ...next.entries].map(e => e.name)).size, 132);
  await writeFile(join(root, "src", "new.txt"), "new");
  await assert.rejects(get({ ...request, cursor: first.nextCursor }), { status: 409 });
  let reads = 0;
  await assert.rejects(workspaceFiles(file, () => ++reads === 1 ? scope : { ...scope, bindingId: "second" }), { status: 409 });
  scope.sessionId = "another";
  await assert.rejects(get(file), { status: 409 });
});

test("workspace files exclude hidden paths, escapes, links, oversized files and unbound roots", async t => {
  const { get, root, dir } = await fixture(t);
  await writeFile(join(dir, "private"), "private");
  await writeFile(join(root, ".env"), "secret");
  await symlink(dir, join(root, "escape"), "dir");
  await link(join(dir, "private"), join(root, "hard"));
  await writeFile(join(root, "large"), "");
  await truncate(join(root, "large"), 4 * 1024 * 1024 + 1);
  const { binding, entries } = await get({ action: "list", path: "" });
  assert.ok(!entries.some(item => item.name === ".env" || item.name === "escape"));
  for (const path of [".env", ".corptie/state", ".git/config", "../private", "src/../../private",
      "/etc/passwd", "src\\file", "C:/Windows", "src//file", "server.pem", "private.key", ""]) {
    await assert.rejects(get({ action: "read", path, binding }), { status: 400 });
  }
  for (const path of ["hard", "escape/private", "src", "missing"]) {
    await assert.rejects(get({ action: "read", path, binding }), { status: 404 });
  }
  await assert.rejects(get({ action: "list", path: "", root }), { status: 400 });
  await assert.rejects(get({ action: "read", path: "large", binding }), { status: 413 });
  await assert.rejects(workspaceFiles({ action: "list", path: "" }, () => null), { status: 404 });
});

test("a folder grant, another principal or a revoked grant never admits a file read", async t => {
  const { scope } = await fixture(t);
  const url = "/client/v1/sessions/session/workspace-files";
  assert.equal(workspacePath("POST", url, false), false);
  assert.equal(workspacePath("POST", url, true), true);
  assert.equal(workspacePath("GET", url, true), false);
  assert.equal(canReadWorkspaceFiles({ desktopOwner: true }, []), true);
  assert.equal(canReadWorkspaceFiles({ sshWorkspace: true, workspaceOwner: false }, []), false);
  assert.equal(canReadWorkspaceFiles({ sshWorkspace: true, workspaceOwner: true }, []), true);
  const device = { id: "paired", remoteAccess: true };
  const devices = [device, { id: "other", workspaceFiles: true }];
  let revoking = false, count = 0;
  const gateway = new ClientDeviceGateway({ state: { devices }, checkAdmin: () => false,
    authenticate: () => ({ deviceId: "paired" }) }, { sessionAPI: {
    readSession: async (id, options) => {
      assert.equal(id, "session");
      assert.deepEqual(options, { includeWorkspaceFiles: true });
      if (++count % 2 === 0 && revoking) delete device.workspaceFiles;
      return { workspaceFiles: scope };
    }
  } });
  const server = createServer((req, res) => void gateway.handle(req, res));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const post = body => fetch("http://127.0.0.1:" + server.address().port + url, {
    method: "POST", headers: { authorization: "Bearer test", "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  const list = { action: "list", path: "" };
  assert.equal((await post(list)).status, 403);
  assert.equal(count, 0);
  device.workspaceFiles = true;
  const allowed = await post(list);
  assert.equal(allowed.status, 200);
  const { binding } = await allowed.json();
  revoking = true;
  const blocked = await post({ action: "read", path: "src/demo.swift", binding });
  assert.equal(blocked.status, 403);
  assert.ok(!(await blocked.text()).includes("dataBase64"));
});
