import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexEnvironmentRegistry } from "../src/runtime/codexEnvironmentRegistry.mjs";
import { CodexAccountManager } from "../src/adapters/codexAccountManager.mjs";

const credential = (id, token = "test-token") => JSON.stringify({ tokens: { account_id: id, access_token: token } });

async function fixture(t, extra = {}) {
  const root = await mkdtemp(join(tmpdir(), "corptie-accounts-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const isolatedHome = join(root, "legacy");
  await mkdir(isolatedHome);
  const original = credential("old");
  await writeFile(join(isolatedHome, "auth.json"), original);
  const registry = new CodexEnvironmentRegistry({ isolatedHome, nativeHome: join(root, "native"),
    path: () => join(root, "environments.json") });
  await registry.initialize();
  await registry.register(registry.current, { threadId: "existing" });
  const options = { registry, path: () => join(root, "accounts.json"), sourceKinds: ["file"],
    readSource: async ({ path }) => ({ content: await readFile(path, "utf8") }), prepare: async () => {},
    bindingCount: profile => Object.keys(registry.state.threads).filter(id => registry.forThread(id).profileId === profile.profileId).length,
    ...extra };
  const manager = new CodexAccountManager(options);
  await manager.initialize();
  return { manager, registry, root, original, options };
}

test("only explicit quota expiration requests login and stale probes cannot invalidate new credentials", async t => {
  const { manager, registry, root } = await fixture(t);
  const profile = registry.current;
  const loginRequired = async () => (await manager.list()).accounts.find(row => row.id === profile.profileId).loginRequired;
  const expired = Object.assign(new Error("quota"), { stderr: '401 Unauthorized {"error":{"code":"token_expired"}}' });
  const fail = error => manager.observeQuota(profile, async () => { throw error; });
  await assert.rejects(fail(new Error("timeout")), /timeout/);
  await assert.rejects(fail(Object.assign(new Error("other"), { stderr: "401 Unauthorized" })), /other/);
  assert.equal(await loginRequired(), false);
  await assert.rejects(fail(expired), expired);
  assert.equal(await loginRequired(), true);
  await manager.observeQuota(profile, async () => ({ available: true }));
  assert.equal(await loginRequired(), false);
  await assert.rejects(fail(expired), expired);
  const source = { kind: "file", path: join(root, "renewed.json") };
  await writeFile(source.path, credential("old", "renewed"));
  const late = manager.observeQuota(profile, async () => {
    await manager.operation({ action: "import", accountId: profile.profileId, source });
    throw expired;
  });
  await assert.rejects(late, expired);
  assert.equal(await loginRequired(), false);
  assert.equal(registry.current.profileId, profile.profileId);
});

test("migration and default switching preserve the original account and its session binding", async t => {
  const { manager, registry, root, original, options } = await fixture(t);
  const old = registry.current;
  const source = { kind: "file", path: join(root, "official-auth.json") };
  await writeFile(source.path, credential("new"));
  const result = await manager.operation({ action: "import", name: "New", source });
  const added = result.accounts.accounts.find(row => row.name === "New");
  assert.equal(result.accounts.selectedAccountId, old.profileId);
  assert.equal((await stat(added.credentialPath)).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(result).includes("test-token"));
  await manager.select(added.id);
  assert.equal(registry.current.profileId, added.id);
  assert.equal(registry.forThread("existing").profileId, old.profileId);
  assert.equal(registry.forThread("unindexed-old").profileId, old.profileId);
  await writeFile(source.path, credential("different"));
  await manager.assertProfileReady(registry.current);
  await manager.assertProfileReady(registry.forThread("existing"));
  assert.equal(await readFile(join(old.home, "auth.json"), "utf8"), original);
  await assert.rejects(manager.operation({ action: "import", accountId: old.profileId, source }), { code: "CODEX_ACCOUNT_MISMATCH" });
  await assert.rejects(manager.operation({ action: "delete", accountId: added.id }), { code: "CODEX_ACCOUNT_IN_USE" });
  const restored = new CodexAccountManager(options);
  await restored.initialize();
  assert.equal((await restored.list()).selectedAccountId, added.id);
  await restored.select(old.profileId);
  await restored.operation({ action: "delete", accountId: added.id });
  assert.equal(await readFile(source.path, "utf8"), credential("different"));
  await assert.rejects(stat(added.credentialPath), { code: "ENOENT" });
});

test("an execution keeps the selected account through concurrent refresh and another selection", async t => {
  let refreshCount = 0;
  const { manager, registry, root, original } = await fixture(t, {
    command: () => "codex", environment: profile => ({ CODEX_HOME: profile.home }),
    refreshCredential: async (_, env) => {
      refreshCount++;
      await writeFile(join(env.CODEX_HOME, "auth.json"), credential("B", "renewed"));
    }
  });
  const owner = registry.current;
  const path = join(root, "source.json");
  await writeFile(path, credential("B", "initial"));
  const imported = await manager.operation({ action: "import", name: "B", source: { kind: "file", path } });
  await manager.select(imported.accounts.accounts.find(row => row.name === "B").id);
  const selected = registry.current;
  const initial = await manager.executionAuthentication(selected);
  assert.equal(initial.chatgptAccountId, "B");
  assert.equal(initial.accessToken, "initial");
  await manager.select(owner.profileId);
  await assert.rejects(manager.executionAuthentication(selected, { previousAccountId: "A" }), { code: "CODEX_ACCOUNT_MISMATCH" });
  const renewed = await Promise.all([1, 2].map(() => manager.executionAuthentication(selected, { previousAccountId: "B" })));
  assert.equal(refreshCount, 1);
  assert.ok(renewed.every(value => value.accessToken === "renewed" && value.chatgptAccountId === "B"));
  assert.equal(await readFile(join(owner.home, "auth.json"), "utf8"), original);
});

test("official login writes to a staging Home and verifies identity before replacing credentials", async t => {
  let notify;
  const { manager, registry, original } = await fixture(t, {
    command: () => "mock-codex",
    environment: profile => ({ CODEX_HOME: profile.home }),
    loginProcess: ({ env, onExit }) => {
      notify = onExit;
      return { close: async () => {}, url: writeFile(join(env.CODEX_HOME, "auth.json"), credential("wrong-account"))
        .then(() => "https://auth.openai.com/authorize") };
    }
  });
  const result = await manager.operation({ action: "login", accountId: registry.current.profileId });
  assert.equal(result.flow.state, "pending");
  notify(true);
  const status = await manager.operation({ action: "loginStatus", loginId: result.flow.id });
  assert.equal(status.flow.state, "failed");
  assert.equal(await readFile(join(registry.current.home, "auth.json"), "utf8"), original);
});

test("discovery lists only readable credentials without reading the keychain implicitly", async t => {
  const { manager, root } = await fixture(t);
  const valid = join(root, "existing.json");
  await writeFile(valid, credential("discovered"));
  manager.candidates = [
    { kind: "file", path: valid },
    { kind: "file", path: join(root, "missing.json") },
    { kind: "keychain", path: valid }
  ];
  const result = await manager.operation({ action: "discover" });
  assert.deepEqual(result.discovered, [{ kind: "file", path: valid, label: "ChatGPT 账号" }]);
  assert.equal(result.accountId, null);
  assert.ok(!JSON.stringify(result).includes("test-token"));
  const imported = await manager.operation({ action: "import", source: result.discovered[0] });
  assert.equal(imported.accounts.accounts.find(account => account.origin === "imported")?.name, "ChatGPT 账号");
  assert.equal(imported.accountId, imported.accounts.accounts.find(account => account.origin === "imported")?.id);
});

test("selecting the same local login twice is idempotent and reuses the registered account", async t => {
  const { manager, root } = await fixture(t);
  const source = { kind: "file", path: join(root, "official-auth.json") };
  await writeFile(source.path, credential("same-account"));
  const first = await manager.operation({ action: "import", source });
  const added = first.accounts.accounts.find(row => row.origin === "imported");
  assert.ok(added);
  assert.equal(first.accountId, added.id);
  const second = await manager.operation({ action: "import", source });
  assert.equal(second.accountId, added.id);
  assert.equal(second.accounts.accounts.filter(row => row.origin === "imported").length, 1);
});

test("removing a native listing preserves its credentials and existing thread binding after restart", async t => {
  const { manager, registry, options } = await fixture(t);
  const native = registry.selection({ mode: "native" });
  await mkdir(native.home);
  const authPath = join(native.home, "auth.json");
  const auth = credential("native-account");
  await writeFile(authPath, auth);
  await registry.register(native, { threadId: "native-thread" });
  await manager.initialize();

  const row = (await manager.list()).accounts.find(account => account.id === native.profileId);
  assert.equal(row.canDelete, true);
  assert.equal(row.removesListingOnly, true);
  assert.equal(row.sessionCount, 1);
  await manager.operation({ action: "delete", accountId: native.profileId });

  const restored = new CodexAccountManager(options);
  await restored.initialize();
  assert.ok(!(await restored.list()).accounts.some(account => account.id === native.profileId));
  assert.equal(registry.forThread("native-thread").profileId, native.profileId);
  await restored.assertProfileReady(registry.forThread("native-thread"));
  assert.equal(await readFile(authPath, "utf8"), auth);
});

test("CLI login reads the trusted URL from stderr and writes only the staging account", async t => {
  const { manager, registry, root, original } = await fixture(t);
  const cli = join(root, "login-cli");
  await writeFile(cli, [
    "#!/bin/sh",
    'test "$1" = "-c" && test "$2" = \'cli_auth_credentials_store="file"\' && test "$3" = login || exit 2',
    'echo "https://example.invalid/not-auth" >&2',
    'echo "https://auth.openai.com/authorize" >&2',
    `echo '${credential("new-cli-user")}' > "$CODEX_HOME/auth.json"`
  ].join("\n"), { mode: 0o700 });
  manager.command = () => cli;
  manager.environment = profile => ({ CODEX_HOME: profile.home });
  const { flow } = await manager.operation({ action: "login" });
  if (flow.authUrl) assert.equal(flow.authUrl, "https://auth.openai.com/authorize");
  const login = manager.logins.get(flow.id);
  // Await the same process close/finish path as the settings status endpoint.
  for (let i = 0; i < 200 && login.outcome === undefined; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(login.outcome, true);
  const status = await manager.operation({ action: "loginStatus", loginId: flow.id });
  assert.equal(status.flow.state, "completed");
  assert.equal(await readFile(join(registry.current.home, "auth.json"), "utf8"), original);
});
