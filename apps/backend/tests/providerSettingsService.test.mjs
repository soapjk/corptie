import assert from "node:assert/strict";
import test from "node:test";
import { createCodexQuotaOverview } from "../src/adapters/codexQuotaOverview.mjs";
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
    ["GET", "quotas"], ["POST", "quotas/refresh"]]) {
    assert.equal(workspacePath(method, base + route), true);
    assert.equal(workspacePath(method, base + route + "?target=other"), false);
  }
  for (const [method, path] of [["DELETE", base + "engines"], ["POST", base + "quotas"], ["PUT", base + "task-creation"],
    ["GET", base + "../providers"], ["GET", "/first-run"], ["POST", "/providers/codex/accounts"]]) {
    assert.equal(workspacePath(method, path), false);
  }
});

function accountsFixture() {
  const records = Object.fromEntries(["a", "b", "c"].map(id => [id, { id, profileId: id, kind: "chatgpt", identity: id }]));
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

test("overview preserves independent engine status and omits credential scope from the wire", async () => {
  const { overview } = accountsFixture();
  const providers = ["codex", "claude", "other", "disabled"].map(id => ({ id, name: id }));
  const setup = { providers, isEnabled: id => id !== "disabled" };
  const registry = {
    supports: (id, capability) => id === "codex" ? capability === caps.ACCOUNT_QUOTA_OVERVIEW_READ :
      id === "claude" && capability === caps.ACCOUNT_USAGE_READ,
    invoke: (_id, _capability, args) => overview(args)
  };
  const service = new ProviderSettingsService({ setup, registry });
  const response = await service.quotas("mac", true);
  assert.deepEqual(response.groups.map(g => g.state), ["available", "unavailable", "unsupported"]);
  assert.equal(response.groups[0].accounts[0].plan, "pro");
  assert.equal(response.groups[0].accounts[0].usage.rateLimits.primary.usedPercent, 18);
  assert.ok(!JSON.stringify(response).includes("accountScope"));
});
