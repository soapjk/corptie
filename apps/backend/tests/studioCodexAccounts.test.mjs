import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { CodexEnvironmentRegistry } from "../src/runtime/codexEnvironmentRegistry.mjs";
import { inspectCodexCredential } from "../src/adapters/codexAccountManager.mjs";
import { StudioCodexAccounts } from "../src/adapters/studioCodexAccounts.mjs";
import { createCodexEnvironmentRuntime } from "../src/agent-provider/bootstrap/codexEnvironmentRuntime.mjs";
import { CodexProviderRuntime } from "../src/agent-provider/bootstrap/codexProviderRuntime.mjs";
import { createProviderModelCatalogLoaders } from "../src/adapters/providerModelCatalogLoaders.mjs";

async function fixture(t) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "studio-accounts-")));
  const source = join(temp, "owner"), studio = join(temp, "studio");
  await mkdir(join(source, "state"), { recursive: true });
  await mkdir(studio);
  const registry = new CodexEnvironmentRegistry({ isolatedHome: join(studio, "runtimes", "codex"),
    path: () => join(studio, "codex-environments.json") });
  const profiles = {}, records = {};
  const credential = (id, token = id) => JSON.stringify({ tokens: { account_id: id,
    access_token: "fixture-" + token, refresh_token: "private-test-value" } });
  for (const id of ["A", "B"]) {
    const home = id === "A" ? join(source, "runtimes", "codex")
      : join(source, "runtimes", "codex-accounts", randomUUID());
    await mkdir(home, { recursive: true });
    const profile = profiles[id] = registry.profile("isolated", home);
    await writeFile(join(home, "auth.json"), credential(id), { mode: 0o600 });
    records[profile.profileId] = { id: profile.profileId, name: "private@example.test",
      profileId: profile.profileId, kind: "chatgpt", identity: inspectCodexCredential(credential(id)).identity };
  }
  await writeFile(join(source, "first-run-setup.json"), JSON.stringify({ providers: { "codex-app-server": { enabled: true } } }));
  await writeFile(join(source, "state", "codex-accounts.json"), JSON.stringify({ accounts: records }));
  async function select(id) {
    const path = join(source, "codex-environments.json");
    await writeFile(path + ".tmp", JSON.stringify({ defaultProfileId: profiles[id].profileId,
      profiles: Object.fromEntries(Object.values(profiles).map(profile => [profile.profileId, profile])),
      threads: { "owner-thread": profiles.A.profileId } }));
    await rename(path + ".tmp", path);
  }
  await select("A");
  let changed;
  const accounts = new StudioCodexAccounts({ sourceRoot: source, registry,
    onSelected: async () => changed?.(), refreshCredential: () => assert.fail("owner controls renewal") });
  t.after(async () => { await accounts.close(); await rm(temp, { recursive: true, force: true }); });
  await accounts.initialize();
  return { registry, accounts, profiles, source, studio, select, credential,
    nextChange: () => new Promise(resolve => { changed = resolve; }) };
}

test("Studio follows atomic owner switches and cannot edit, copy or refresh the source login", { timeout: 10000 }, async t => {
  const { registry, accounts, profiles, select, source, studio, credential, nextChange } = await fixture(t);
  const a = registry.current;
  assert.equal(await realpath(a.home), a.home);
  const shown = await accounts.list();
  assert.equal(shown.accounts.length, 1);
  assert.equal(shown.accounts[0].canReauthorize, false);
  assert.equal(shown.accounts[0].state, "ready");
  assert.ok(!JSON.stringify(shown).includes(source));
  assert.doesNotMatch(JSON.stringify(shown), /fixture-|private|example\.test/);
  assert.equal((await accounts.executionAuthentication(a)).chatgptAccountId, "A");
  await registry.register(a, { threadId: "local-thread" });
  const changed = nextChange();
  await select("B");
  let timer;
  try {
    await Promise.race([changed, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Account selection change was not observed")), 5000);
    })]);
  } finally { clearTimeout(timer); }
  const b = registry.current;
  assert.equal(await realpath(b.home), b.home);
  assert.notEqual(a.profileId, b.profileId);
  assert.equal(registry.forThread("local-thread").home, a.home);
  assert.equal(registry.state.threads["owner-thread"], undefined);
  assert.ok(a.home.startsWith(studio + "/") && b.home.startsWith(studio + "/"));
  assert.ok(!(await readFile(registry.path(), "utf8")).includes(source));
  await assert.rejects(accounts.executionAuthentication(a), { code: "CODEX_ACCOUNT_NOT_READY" });
  await assert.rejects(accounts.executionAuthentication(b, { previousAccountId: "A" }), { code: "CODEX_ACCOUNT_MISMATCH" });
  const path = join(profiles.B.home, "auth.json");
  await writeFile(path, credential("B", "renewed"));
  assert.equal((await accounts.executionAuthentication(b, { previousAccountId: "B" })).accessToken, "fixture-renewed");
  for (const action of ["login", "delete", "rename", "import"]) {
    await assert.rejects(accounts.operation({ action }), { code: "STUDIO_ACCOUNT_MANAGED" });
  }
  assert.equal(await readFile(path, "utf8"), credential("B", "renewed"));
  await assert.rejects(readFile(join(b.home, "auth.json")), { code: "ENOENT" });
  await writeFile(path, credential("A"));
  await assert.rejects(accounts.executionAuthentication(b), { code: "CODEX_ACCOUNT_NOT_READY" });
  await rm(path);
  await symlink(join(profiles.A.home, "auth.json"), path);
  await assert.rejects(accounts.executionAuthentication(b), { code: "CODEX_CREDENTIAL_INVALID" });
  await rm(join(source, "codex-environments.json"));
  await assert.rejects(accounts.assertProfileReady(b));
  assert.equal((await accounts.list()).selectedAccountId, null);
});

test("a live Studio thread retains its storage and uses the newly selected account after the active turn", async t => {
  const { accounts, registry, select } = await fixture(t);
  const storage = registry.current;
  await registry.register(storage, { threadId: "local" });
  let busy = false;
  const calls = [];
  const runtime = createCodexEnvironmentRuntime({ registry, externalAuthentication: true,
    environment: p => ({ CODEX_HOME: p.home }), prepare: async () => {}, canRelease: async () => !busy,
    assertProfileReady: p => accounts.assertProfileReady(p),
    executionAuthentication: (p,r) => accounts.executionAuthentication(p,r),
    createRuntime(options) {
      const instance = new CodexProviderRuntime(options);
      instance.ensureThreadResumed = async () => {
        const connection = await instance.connectionOptions();
        const login = await connection.executionAuthentication(null);
        calls.push([connection.env.CODEX_HOME, login.chatgptAccountId]);
      };
      return instance;
    }
  });
  t.after(() => runtime.close());
  await runtime.ensureThreadResumed("local", {});
  busy = true;
  await select("B"); await accounts.synchronize();
  await assert.rejects(runtime.ensureThreadResumed("local", {}), { code: "CODEX_ACCOUNT_SWITCH_BUSY" });
  busy = false;
  await runtime.ensureThreadResumed("local", {});
  assert.deepEqual(calls, [[storage.home, "A"], [storage.home, "B"]]);
});

test("Studio accepts only the current account's fresh local usage and sends no login data", async t => {
  const { accounts, registry, select } = await fixture(t);
  const current = registry.current;
  const accountScope = accounts.record(current.profileId).identity;
  const response = { accountFresh: true, account: { available: true, accountScope, rateLimits: { limitId: "test" } } };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "http://127.0.0.1:47321/provider-model-usage?provider=codex-app-server");
    assert.deepEqual(Object.keys(options).sort(), ["redirect", "signal"]);
    assert.equal(options.redirect, "error");
    return Response.json(response);
  });
  const read = profile => accounts.observeQuota(profile, () => assert.fail("must not refresh the owner's login"));
  assert.equal((await read(current)).rateLimits.limitId, "test");
  response.accountFresh = false;
  await assert.rejects(read(current), { code: "STUDIO_QUOTA_UNAVAILABLE" });
  response.accountFresh = true;
  await select("B"); await accounts.synchronize();
  await assert.rejects(read(registry.current), { code: "STUDIO_QUOTA_UNAVAILABLE" });
});

test("catalog uses the private ACP account channel even in the same storage Home", async t => {
  const { registry, accounts, studio, select } = await fixture(t);
  const program = join(studio, "codex.cjs");
  await writeFile(program, `#!/usr/bin/env node
let active;
const reply=(id,result)=>console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
require("node:readline").createInterface({input:process.stdin}).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if(id==null)return;
  if(method==="initialize"){
    if(!require("node:fs").statSync(process.env.CODEX_HOME).isDirectory())process.exit(3);
    return reply(id,{codexHome:process.env.CODEX_HOME});
  }
  if(method==="account/login/start"){
    if(!process.argv.includes('cli_auth_credentials_store="ephemeral"'))process.exit(1);
    active=params.chatgptAccountId;
    return reply(id,{type:"chatgptAuthTokens"});
  }
  if(!active)process.exit(2);
  if(method==="account/read")return reply(id,{account:{type:"chatgpt",email:"test@example.test",planType:"plus"},requiresOpenaiAuth:true});
  if(method==="model/list")return reply(id,{data:[{id:active,model:active,displayName:active,isDefault:true,supportedReasoningEfforts:[]}],nextCursor:null});
  if(method==="config/read")return reply(id,{config:{model:active},layers:[], origins:{}});
  reply(id,{data:[]});
});`, { mode: 0o700 });
  const env = () => ({ HOME: studio, CODEX_HOME: registry.current.home, PATH: process.env.PATH });
  const catalog = createProviderModelCatalogLoaders({ defaultWorkspacePath: () => studio, codexCommand: () => program,
    codexEnvironment: env, codexAuthentication: () => accounts.executionAuthentication.bind(accounts, registry.current) });
  assert.equal((await catalog.loadCodexModels()).models[0].id, "A");
  await select("B"); await accounts.synchronize();
  assert.equal((await catalog.loadCodexModels()).models[0].id, "B");
});
