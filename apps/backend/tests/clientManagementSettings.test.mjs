import assert from "node:assert/strict";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ClientManagementSettings } from "../src/application/clientManagementSettings.mjs";
import { ClientControlReadAPI } from "../src/application/clientControlReadAPI.mjs";

const query = () => new URLSearchParams();

test("paired roles use the original repository, reject stale drafts and never copy paths into device projections", async () => {
  const store = new CorptieStore({ dbPath: ":memory:", configPath: "/unused-mobile-role-config", manageProcessEnvironment: false });
  try {
    await store.initialize({ resolveDataPath: false });
    const events = [];
    const api = new ClientManagementSettings({ store, emit: (...event) => events.push(event), mcp: { listForAgent: () => ["mcp:demo"] } });
    const draft = { name: "研究员", systemPrompt: "仅在详情展示", description: "研究数据", skillIds: [], requestId: "role-demo-01",
      avatarReference: "corptie-role-avatar://v1/pixel-robot" };
    const { id } = await api.write(["roles"], draft, "device1");
    const revision = store.stateRevision();
    assert.deepEqual(await api.write(["roles"], draft, "device1"), { id });
    assert.equal(store.stateRevision(), revision);
    assert.equal(events.length, 1);
    const detail = await api.read(["roles", id], query());
    assert.equal(detail.systemPrompt, draft.systemPrompt);
    assert.deepEqual(detail.mcpIds, ["mcp:demo"]);
    assert.equal(detail.workDir, undefined);
    assert.equal(detail.avatarReference, draft.avatarReference);
    const control = new ClientControlReadAPI({ lists: { agents: () => [store.getAgent(id)] } });
    const summary = (await control.list("agents")).items[0];
    assert.equal(summary.avatarReference, draft.avatarReference);
    assert.equal(summary.systemPrompt, undefined);
    const edited = { ...draft, name: "研究", expectedUpdatedAt: detail.updatedAt, expectedSkillIds: [] };
    await assert.rejects(api.write(["roles", id], { ...edited, workDir: "/private" }, "device1"), { code: "INVALID_SETTINGS_INPUT" });
    await assert.rejects(api.write(["roles", id], { ...edited, expectedUpdatedAt: "stale" }, "device1"), { code: "ROLE_CHANGED" });
    await assert.rejects(api.write(["roles", id, "delete"], { expectedUpdatedAt: "stale" }, "device1"), { code: "ROLE_CHANGED" });
    store.createRegistrySkill({ id: "skill:example", name: "Role skill", source: "/private/skill" });
    await assert.rejects(api.write(["roles", id], { ...edited, expectedSkillIds: ["skill:wrong"] }, "device1"), { code: "ROLE_CHANGED" });
    await api.write(["roles", id], { ...edited, skillIds: ["skill:example"] }, "device1");
    assert.equal(store.getRole(id).name, edited.name);
    assert.deepEqual(store.listRegistrySkillIdsForAgent(id), ["skill:example"]);
    store.updateRole(id, { avatarPath: "/private/custom.png" });
    assert.equal((await control.list("agents")).items[0].avatarReference, undefined);
    const custom = await api.read(["roles", id], query());
    assert.equal(custom.avatarReference, undefined);
    await api.write(["roles", id, "delete"], { expectedUpdatedAt: custom.updatedAt }, "device1");
    assert.equal(store.getRole(id), null);
    assert.doesNotMatch(JSON.stringify(events), /private|仅在详情/);
  } finally { await store.close(); }
});

test("proxy settings redact private fields, preserve unrelated profiles and reject concurrent writes", async () => {
  const settings = {
    agentProxy: {
      codex: { httpProxy: "http://user:secret@localhost:8080", httpsProxy: "https://example.test/private?q=secret",
        allProxy: "socks5://127.0.0.1:1080", enabled: false, noProxy: "localhost,::1" },
      choiceParser: { enabled: false }
    }
  };
  let changed = 0;
  const api = new ClientManagementSettings({
    settings: { settings: () => settings, updateSettings: input => Object.assign(settings, input) },
    proxyChanged: () => { changed++; }
  });
  const before = (await api.read(["proxy"], query()))[0];
  assert.doesNotMatch(JSON.stringify(before), /secret|user:|private/);
  assert.equal(before.allProxy, "socks5://127.0.0.1:1080");
  await assert.rejects(api.write(["proxy"], { ...before, httpProxy: "" }), { code: "PROXY_INVALID" });
  await assert.rejects(api.write(["proxy"], { ...before, allProxy: "https://user:secret@localhost" }), { code: "PROXY_INVALID" });
  await api.write(["proxy"], before);
  assert.equal(changed, 0);
  const after = await api.write(["proxy"], { ...before, enabled: true });
  assert.equal(changed, 1);
  assert.equal(after.enabled, true);
  assert.match(settings.agentProxy.codex.httpProxy, /secret/);
  assert.equal(settings.agentProxy.choiceParser.enabled, false);
  await assert.rejects(api.write(["proxy"], before), { code: "PROXY_CHANGED" });
});

test("memory pages retain role scope, review state, cursor and version without audit payloads", async () => {
  const reads = [], writes = [];
  const store = {
    readUserMemoryPage: async input => {
      reads.push(input);
      return { items: [{ id: "m:1", content: "example", owner_type: "agent", kind: "fact", source_type: "extracted",
        promotion_status: "candidate", version: 4, source_json: "private" }], nextCursor: { updatedAt: "now", id: "m:1" } };
    },
    readUserMemoryJobs: () => [{ session_id: "s", state: "queued", updated_at: "now", last_error: "private" }],
    command: async (name, [request]) => { writes.push([name, request.args]); }
  };
  const api = new ClientManagementSettings({ store });
  const params = new URLSearchParams({ status: "candidate", roleId: "agent:r", query: "example" });
  const page = await api.read(["memory"], params);
  assert.equal(page.items[0].reviewable, true);
  assert.doesNotMatch(JSON.stringify([page, await api.read(["memory-jobs"], query())]), /private/);
  params.set("cursor", page.nextCursor);
  await api.read(["memory"], params);
  assert.deepEqual(reads[1], { ownerType: "agent", ownerId: "agent:r", status: "candidate", sourceType: "extracted",
    query: "example", cursor: { updatedAt: "now", id: "m:1" }, limit: 50 });
  params.append("roleId", "other");
  await assert.rejects(api.read(["memory"], params), { code: "INVALID_SETTINGS_INPUT" });
  await assert.rejects(api.write(["memory", "m:1"], { action: "confirm" }, "paired"), { code: "INVALID_SETTINGS_INPUT" });
  await api.write(["memory", "m:1"], { action: "confirm", expectedVersion: 4 }, "paired");
  assert.deepEqual(writes, [["reviewUserMemoryRecord", ["m:1", { action: "confirm", expectedVersion: 4 },
    { actorId: "user:device:paired", expectedVersion: 4 }]]]);
});

test("MCP and gateway summaries exclude credentials, trusted paths and runtime errors", async () => {
  const api = new ClientManagementSettings({
    settings: { settings: () => ({ gateway: { trustedWorkspaces: ["/private"] } }) },
    gateway: { listBots: () => [{ id: "b", name: "飞书", appId: "private", lastError: "private", enabled: true, runtime: "running" }],
      updateBot: (id, input) => ({ id, name: "飞书", ...input, profile: "private" }) },
    mcp: { list: () => [{ serverId: "s", name: "tool", enabled: false, headers: { secret: "private" } }],
      assignmentDetailsForAgent: () => [{ serverId: "s", hasOwnCredentials: true }] },
    emit() {}
  });
  const gateway = await api.read(["gateway"], query());
  assert.equal(gateway.trustedWorkspaceCount, 1);
  const mcp = await api.read(["mcps"], query());
  const bot = await api.write(["gateway", "b"], { enabled: false });
  assert.equal(bot.enabled, false);
  assert.doesNotMatch(JSON.stringify([mcp, gateway, bot]), /private/);
  await assert.rejects(api.write(["gateway", "b"], { enabled: true, name: "other" }), { code: "INVALID_SETTINGS_INPUT" });
  await assert.rejects(api.write(["roles", "r", "mcps", "s"], { enabled: false }), { code: "MCP_CREDENTIALS_MANAGED_ON_HOST" });
});
