import assert from "node:assert/strict";
import test from "node:test";
import { createCodexQuotaOverview } from "../src/adapters/codexQuotaOverview.mjs";
import { createProviderRuntimeRegistryComposition } from "../src/agent-provider/bootstrap/providerRuntimeRegistryComposition.mjs";
import { createClaudeAcpProvider } from "../src/agent-provider/providers/claudeAcpProvider.mjs";
import { createAccountQuotaMonitor } from "../src/application/accountQuotaMonitor.mjs";
import { FirstRunSetupService } from "../src/application/firstRunSetupService.mjs";
import { ProviderSettingsService } from "../src/application/providerSettingsService.mjs";
import { ProviderExecutableDiscovery } from "../src/application/providerExecutableDiscovery.mjs";
import { workspacePath } from "../src/application/hostWorkspaceRelay.mjs";
import { AGENT_PROVIDER_CAPABILITIES as caps } from "../src/agent-provider/contracts.mjs";

function fixture() {
  const commits = [];
  const provider = {
    id: "codex-app-server", name: "Codex", discover: () => "/bin/echo",
    configure: async path => { commits.push(path); },
    programDiscovery: new ProviderExecutableDiscovery({
      candidates: () => [{ path: "/bin/echo", source: "bundled" }, { path: "/bin/sh", source: "cli" }],
      probeVersion: async () => ({ state: "discovered", version: "1.2.3" })
    })
  };
  const setup = new FirstRunSetupService({ providers: [provider], hasProjects: () => assert.fail("no workspace scan") });
  setup.state.providers[provider.id] = { enabled: true, selectionMode: "manual", configuredPath: "/bin/echo" };
  setup.save = async next => { setup.state = next; };
  const service = new ProviderSettingsService({ setup, registry: {} });
  return { service, provider, setup, commits };
}

test("empty account managers advertise management without a full account scan", async () => {
  const { service, provider } = fixture();
  assert.equal((await service.readEngines("mac")).engines[0].supportsAccountManagement, false);
  provider.accounts = { settingsAccounts: () => [], list: () => assert.fail("no binding enumeration") };
  const { engines: [engine] } = await service.readEngines("mac");
  assert.equal(engine.supportsAccountManagement, true);
  assert.deepEqual(engine.accounts, []);
});

test("device projection distinguishes equal versions and rejects stale, cross-device and arbitrary selections", async () => {
  const { service, commits } = fixture();
  const { engines: [row] } = await service.readEngines("mac");
  assert.equal(row.programs.length, 2);
  assert.notEqual(row.programs[0].id, row.programs[1].id);
  assert.equal(row.programs[0].version, row.programs[1].version);
  assert.equal(row.programs.find(p => p.effective).path, "/bin/echo");
  assert.ok(!JSON.stringify(row).includes("fingerprint"));
  const programId = row.programs.find(p => p.path === "/bin/sh").id;
  const changes = [{ providerId: row.id, before: { programId: row.programId }, values: { programId } }];
  const save = (host, items) => service.saveChanges(host, { serverId: "mac", changes: items }, () => {});
  await assert.rejects(save("other", changes), { code: "ENGINE_CHANGED" });
  await assert.rejects(save("mac", [{ ...changes[0], values: { programId: "/bin/sh" } }]), { code: "ENGINE_SELECTION_INVALID" });
  await assert.rejects(save("mac", [{ ...changes[0], values: { path: "/tmp/unlisted" } }]), { code: "ENGINE_SELECTION_INVALID" });
  assert.deepEqual(commits, []);
  const saved = await save("mac", changes);
  assert.equal(saved.engines[0].programId, programId);
  assert.equal(saved.outcomes[0].state, "applied");
  await assert.rejects(save("mac", changes), { code: "ENGINE_CHANGED" });
  assert.deepEqual(commits, ["/bin/sh"]);
});

test("adding a manual file on the target only prepares a choice and never switches or executes it", async () => {
  const { service, commits, provider } = fixture();
  const input = { serverId: "mac", providerId: provider.id, path: "/bin/ls" };
  const result = await service.addProgram("mac", input, () => {});
  assert.equal(result.engines[0].programs.find(p => p.id === result.pickedProgramId).path, input.path);
  assert.notEqual(result.pickedProgramId, result.engines[0].programId);
  assert.equal(provider.programDiscovery.inventory.length, 2);
  assert.deepEqual(commits, []);
  await assert.rejects(service.addProgram("other", input, () => {}), { code: "ENGINE_CHANGED" });
  await assert.rejects(service.addProgram("mac", { ...input, path: "relative" }, () => {}), { code: "PROGRAM_NOT_EXECUTABLE" });
});

test("only changed fields apply, with partial outcomes if account activation fails", async () => {
  const { service, provider } = fixture();
  provider.accounts = {
    settingsAccounts: () => [{ id: "a", name: "A", current: true, selectable: true },
      { id: "b", name: "B", current: false, selectable: true }],
    validateSelection: async () => {},
    select: async () => { throw new Error("local failure"); },
    list: () => assert.fail("no session binding enumeration")
  };
  const { engines: [row] } = await service.readEngines("mac");
  const programId = row.programs.find(item => item.id !== row.programId).id;
  const saved = await service.saveChanges("mac", { serverId: "mac", changes: [{
    providerId: row.id, before: { accountId: "a", programId: row.programId },
    values: { programId, accountId: "b" }
  }] }, () => {});
  assert.equal(saved.engines[0].enabled, true);
  assert.equal(saved.engines[0].accountId, "a");
  assert.deepEqual(saved.outcomes.map(item => item.state), ["applied", "notApplied"]);
  assert.ok(saved.message);
});

test("workspace proxy exposes the same authenticated device operations with exact paths", () => {
  const base = "/client/v1/provider-settings/";
  for (const [method, route] of [["GET", "engines"], ["PUT", "engines"], ["POST", "engines/programs"],
    ["GET", "token-usage/1"], ["GET", "token-usage/7"], ["GET", "token-usage/30"],
    ["GET", "quotas"], ["POST", "quotas/refresh"], ["PUT", "task-creation"], ["GET", "foundation-model"], ["PUT", "foundation-model"]]) {
    assert.equal(workspacePath(method, base + route), true);
    assert.equal(workspacePath(method, base + route + "?target=other"), false);
  }
  for (const method of ["GET", "POST"]) {
    assert.equal(workspacePath(method, "/client/v1/settings/verification-budget"), true);
    assert.equal(workspacePath(method, "/client/v1/settings/verification-budget?x=1"), false);
    assert.equal(workspacePath(method, "/settings"), false);
  }
  for (const [method, path] of [["DELETE", base + "engines"], ["POST", base + "quotas"], ["POST", base + "task-creation"],
    ["POST", base + "token-usage/7"], ["GET", base + "token-usage/0"], ["GET", base + "token-usage/31"],
    ["GET", base + "token-usage/7/"], ["GET", base + "../providers"], ["GET", "/first-run"], ["POST", "/providers/codex/accounts"]]) {
    assert.equal(workspacePath(method, path), false);
  }
});

function accountsFixture(ids = ["a", "b", "c"]) {
  const records = Object.fromEntries(ids.map(id => [id, { id, profileId: id, kind: "chatgpt", identity: id }]));
  const accounts = { state: { accounts: records }, registry: { current: { profileId: "a" } },
    settingsAccounts: () => Object.values(records).map(row => ({ id: row.id, current: row.id === "a", name: row.id })),
    profile: record => ({ mode: "isolated", profileId: record.id }),
    status: async () => ({ state: "ready" }), record: id => records[id],
    select: () => assert.fail("reading quotas must not select an account") };
  let time = 100_000;
  const quota = usedPercent => ({ available: true, accountScope: "internal",
    rateLimits: { limitId: "codex", planType: "pro", primary: { usedPercent, windowDurationMins: 10080 } } });
  const monitor = { readSnapshot: async () => ({ observedAt: time, account: quota(18) }) };
  let calls = 0;
  const runtime = { readAccountRateLimitsForProfile: async profile => {
    calls++;
    if (profile.profileId === "c") throw new Error("temporarily unavailable");
    assert.equal(profile.profileId, "b");
    return quota(87);
  } };
  const overview = createCodexQuotaOverview({ accounts, runtime, monitor, now: () => time });
  return { overview, runtime, accounts, calls: () => calls, advance: delta => { time += delta; } };
}

test("isolated account refresh coalesces across clients, observes throttling and preserves the executing account", async () => {
  const f = accountsFixture();
  assert.deepEqual((await f.overview()).map(row => row.state), ["ready", "pending", "pending"]);
  assert.equal(f.calls(), 0);
  const [rows] = await Promise.all([f.overview({ refresh: true }), f.overview({ refresh: true })]);
  assert.equal(f.calls(), 2);
  assert.deepEqual(rows.map(row => row.state), ["ready", "ready", "failed"]);
  assert.equal(rows[0].account.rateLimits.primary.usedPercent, 18);
  assert.equal(rows[1].account.rateLimits.primary.usedPercent, 87);
  assert.equal(f.accounts.registry.current.profileId, "a");
  await f.overview({ refresh: true });
  assert.equal(f.calls(), 2);
  f.advance(301_000);
  f.runtime.readAccountRateLimitsForProfile = async () => { throw new Error("offline"); };
  const failed = await f.overview({ refresh: true, accountId: "b" });
  assert.equal(failed[1].state, "failed");
  assert.equal(failed[1].observedAt, rows[1].observedAt);
  assert.equal(failed[1].account.rateLimits.primary.usedPercent, 87);
  f.accounts.state.accounts.b.identity = "replaced";
  const updated = await f.overview();
  assert.equal(updated[1].state, "pending");
  assert.equal(updated[1].account, undefined);
});

test("a changed account during an independent query never receives the previous account's result", async () => {
  const f = accountsFixture();
  f.runtime.readAccountRateLimitsForProfile = async () => {
    f.accounts.state.accounts.b.identity = "new identity";
    return { available: true, rateLimits: { primary: { usedPercent: 41 } } };
  };
  const rows = await f.overview({ refresh: true, accountId: "b" });
  assert.ok(!rows.some(row => row.id === "b" && row.account));
  const next = await f.overview();
  assert.equal(next.find(row => row.id === "b").state, "pending");
});

test("source selection uses a target reference without exporting credentials or changing the program", async () => {
  const { service, setup, provider, commits } = fixture();
  const id = provider.id;
  const candidate = { kind: "cli", path: "/private/secret-source", label: "CLI" };
  const current = { kind: "connection", path: "/private/connection" };
  const runtime = setup.runtimeSettings = {
    sources: { [id]: current },
    adapters: { [id]: { candidates: [candidate], read() {} } },
    inspect: async () => ({ state: "found", value: { content: "test-credential" } }),
    isBusy: async () => false,
    validateSource: async (_, source) => assert.equal(source.path, candidate.path),
    saveSource: async (_, source) => { runtime.sources[id] = source; }
  };
  const { engines: [engine] } = await service.readEngines("mac");
  assert.doesNotMatch(JSON.stringify(engine), /test-credential|private\//);
  const next = engine.sources.find(source => source.name === candidate.label);
  const changes = [{ providerId: id, before: { sourceId: engine.sourceId }, values: { sourceId: next.id } }];
  const result = await service.saveChanges("mac", { serverId: "mac", changes }, () => {});
  assert.equal(result.engines[0].sourceId, next.id);
  assert.equal(result.outcomes[0].state, "applied");
  assert.deepEqual(commits, []);
});

function quotaService(readCodexQuotaOverview) {
  const providers = ["codex-app-server", "claude-sdk", "openclacky", "disabled"].map(id => ({ id, name: id }));
  const setup = { providers, isEnabled: id => id !== "disabled" };
  const registry = createProviderRuntimeRegistryComposition(new Proxy({
    claudeProviderRuntime: createClaudeAcpProvider({}), openClackyManager: {}, codexRuntime: {},
    readCodexQuotaOverview
  }, { get: (target, key) => key in target ? target[key] : () => assert.fail(String(key)) }));
  return new ProviderSettingsService({ setup, registry });
}

test("production registry routes settings reads and targeted refreshes to the Codex account overview", async () => {
  const f = accountsFixture();
  const service = quotaService(f.overview);
  const response = await service.quotas("mac");
  assert.deepEqual(response.groups.map(g => [g.id, g.state]), [
    ["codex-app-server", "available"], ["claude-sdk", "unsupported"], ["openclacky", "unsupported"]
  ]);
  const [codex, claude] = response.groups;
  assert.equal(service.registry.supports(claude.id, caps.ACCOUNT_USAGE_READ), true);
  assert.deepEqual(claude.accounts, []);
  assert.deepEqual(codex.accounts.map(row => row.state), ["ready", "pending", "pending"]);
  assert.equal(codex.accounts[0].plan, "pro");
  assert.equal(codex.accounts[0].usage.rateLimits.primary.usedPercent, 18);
  assert.equal(f.calls(), 0);

  const refreshed = await service.quotas("mac", true, { providerId: codex.id, accountId: "b" });
  assert.equal(f.calls(), 1);
  const rows = refreshed.groups[0].accounts;
  assert.deepEqual(rows.map(row => row.state), ["ready", "ready", "pending"]);
  assert.equal(rows[1].usage.rateLimits.primary.usedPercent, 87);
  assert.equal(f.accounts.registry.current.profileId, "a");
  assert.ok(!JSON.stringify(refreshed).includes("accountScope"));
});

test("a single current account can join the first monitor read without starting a second upstream request", async () => {
  const { accounts, runtime } = accountsFixture(["a"]);
  const gate = Promise.withResolvers();
  let reads = 0, snapshot;
  const monitor = createAccountQuotaMonitor({
    providerId: "codex-app-server", currentScope: () => "a",
    store: { getRuntimeState: () => snapshot, setRuntimeState: (_, value) => { snapshot = value; } },
    fetchQuota: () => { reads++; return gate.promise; }
  });
  const service = quotaService(createCodexQuotaOverview({ accounts, runtime, monitor }));
  const empty = await service.quotas("mac", true);
  assert.equal(empty.groups[0].accounts[0].state, "unavailable");
  const initial = monitor.refresh();
  const cached = await service.quotas("mac");
  assert.equal(cached.groups[0].accounts[0].state, "pending");
  const next = service.quotas("mac", true);
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve({ available: true, rateLimits: { primary: { usedPercent: 23 } } });
  const [updated] = await Promise.all([next, initial]);
  assert.equal(updated.groups[0].accounts[0].state, "ready");
  assert.equal(updated.groups[0].accounts[0].usage.rateLimits.primary.usedPercent, 23);
  assert.equal(reads, 1);
});

test("settings distinguish a missing quota reader, an empty account list and a failed reader", async () => {
  for (const [reader, state] of [
    [undefined, "unsupported"],
    [async () => [], "noAccounts"],
    [async () => { throw new Error("offline"); }, "failed"]
  ]) {
    const { groups } = await quotaService(reader).quotas("mac", true);
    assert.equal(groups.find(g => g.id === "codex-app-server").state, state);
  }
});
