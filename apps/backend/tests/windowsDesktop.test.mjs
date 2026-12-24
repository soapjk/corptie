import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { desktopProviderSetup } from "../src/application/desktopProviderSetup.mjs";
import { resolveProjectDirectory } from "../src/application/clientProjectDirectories.mjs";
import { captureHostRoots, hostDirectoryPolicy } from "../src/runtime/windowsHostDirectories.mjs";
import { ensureProviderMemoryLink } from "../src/runtime/corptieAgentMemory.mjs";
import { linkSharedAgentConfiguration } from "../src/runtime/sharedAgentConfiguration.mjs";

async function temporary(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "corptie-desktop-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("only local owner may pick a project outside the shared roots", async t => {
  const root = await temporary(t);
  const shared = join(root, "projects");
  await mkdir(shared);
  const store = { hostDirectories: hostDirectoryPolicy(await captureHostRoots([shared])) };
  const owner = await resolveProjectDirectory(root, store, { desktopOwner: true });
  assert.equal(owner.path, root);
  for (const identity of [undefined, { sshWorkspace: true, workspaceOwner: true }, { pairedDevice: true }]) {
    await assert.rejects(resolveProjectDirectory(root, store, identity), { code: "DIRECTORY_OUTSIDE_ROOT" });
    assert.equal((await resolveProjectDirectory(shared, store, identity)).path, shared);
  }
});

test("managed memory and shared configuration work for an ordinary desktop user", async t => {
  const root = await temporary(t);
  const source = join(root, "instructions"), dest = join(root, "provider", "AGENTS.md");
  await writeFile(source, "managed");
  await mkdir(join(root, "provider"));
  await writeFile(dest, "custom");
  assert.equal(await ensureProviderMemoryLink(source, dest), true);
  assert.equal(await readFile(dest + ".pre-unified-memory", "utf8"), "custom");
  assert.equal(await ensureProviderMemoryLink(source, dest), false);
  await writeFile(source, "updated");
  assert.equal(await readFile(dest, "utf8"), "updated");
  const opts = { mainPath: root, targetPath: join(root, "worktree"), paths: ["provider", "instructions"],
    execFile: async () => { throw Error("untracked"); } };
  assert.deepEqual((await linkSharedAgentConfiguration(opts)).linked, opts.paths);
  assert.deepEqual((await linkSharedAgentConfiguration(opts)).alreadyLinked, opts.paths);
});

test("the selected official account is enabled once after login, without leaking profile details", async () => {
  const changes = [];
  let ready = false;
  const setup = { state: { completed: false }, isEnabled: () => !!changes.length,
    async saveSettings(_, { prepare }) { changes.push(await prepare()); },
    async complete() { this.state.completed = true; },
    async accountOperation(provider, input) {
      assert.equal(provider, "codex-app-server");
      const accounts = { accounts: ready ? [{ id: "a", accountLabel: "Alice", isDefault: true,
        canSelect: true, canReauthorize: true, credentialPath: "private" }] : [], candidates: ["private"] };
      if (!input) return accounts;
      if (input.action === "login") return { accounts, flow: { id: "internal", authUrl: "https://auth.openai.com/" } };
      assert.equal(input.loginId, "internal");
      return { accounts, accountId: ready ? "a" : null, flow: { state: ready ? "completed" : "pending" } };
    } };
  const call = desktopProviderSetup(setup);
  assert.equal((await call({ action: "login" })).pending, true);
  assert.equal((await call({ action: "account" })).pending, true);
  assert.deepEqual(changes, []);
  ready = true;
  const state = await call({ action: "account" });
  assert.equal(state.enabled, true);
  assert.equal(state.pending, false);
  assert.equal(state.accounts[0].name, "Alice");
  assert.doesNotMatch(JSON.stringify(state), /private|internal|credential/);
  assert.equal(setup.state.completed, true);
  await call({ action: "account" });
  assert.deepEqual(changes, [{ providers: [{ providerId: "codex-app-server", enabled: true, accountId: "a" }] }]);
});
