import assert from "node:assert/strict";
import test from "node:test";
import { FoundationSettingsService, handleChoiceParserTestHttpRequest } from "../src/application/modelSettingsHttpApi.mjs";

function fixture() {
  const calls = [];
  const dependencies = {
    store: { migrationInProgress: false, settings: () => ({ choiceParser: { provider: "fixture", enabled: true }, agentProxy: { enabled: true } }) },
    registry: { supports: (id) => { calls.push(["provider", id]); return id === "test"; } },
    backgroundAgentService: { cancelCapabilityOperations: () => calls.push(["cancel"]) },
    taskSummaryService: {
      running: new Map([["task", {}]]), request: (id) => calls.push(["request", id]),
      onProviderChanged: () => calls.push(["changed"])
    },
    parseChoiceStageWithConfiguredParser: async (...args) => { calls.push(["parse", ...args]); return { options: ["one", "two"] }; },
    readJson: async (request) => request.body,
    sendJson: (response, status, body) => response.resolve({ status, body })
  };
  function dispatch(path, method, body = {}) {
    let resolve;
    const result = new Promise((done) => { resolve = done; });
    const context = { ...dependencies, request: { method, body }, response: { resolve }, url: new URL(path, "http://localhost") };
    const handled = handleChoiceParserTestHttpRequest(context);
    return { handled, result };
  }
  return { calls, dependencies, dispatch };
}

test("provider validation and save precede background cancellation and summary refresh", async () => {
  const f = fixture();
  const settings = { revision: "1", value: { mode: "default", model: "", reasoning: "", providerId: "", baseURL: "", apiKey: "" }, publicValue: () => ({ mode: "provider" }),
    save: input => { f.calls.push(["save", input]); settings.revision = "2"; } };
  const service = new FoundationSettingsService({ ...f.dependencies, settings });
  const value = { mode: "provider", providerId: "test", baseURL: "", model: "", reasoning: "" };
  const result = await service.save({ value, revision: "1" }, true, () => {});
  assert.equal(result.revision, "2");
  assert.deepEqual(f.calls, [["provider", "test"], ["save", { ...value, apiKey: "" }], ["cancel"], ["request", "task"], ["changed"]]);
  await assert.rejects(service.save({ value, revision: "1" }, true), { code: "SETTINGS_CHANGED" });
  await assert.rejects(service.save({ value: { ...value, providerId: "disabled" }, revision: "2" }, true),
    { code: "PROVIDER_CAPABILITY_UNAVAILABLE" });
});

test("foundation credentials stay on the target and never follow an endpoint change", async t => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { FoundationModelSettings } = await import("../src/application/foundationModelSettings.mjs");
  const path = mkdtempSync(join(tmpdir(), "foundation-test-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const settings = new FoundationModelSettings(path);
  const service = new FoundationSettingsService({ ...fixture().dependencies, settings });
  const value = { mode: "api", providerId: "", baseURL: "https://one.example/v1", model: "example", reasoning: "" };
  const submit = (fields, canEdit = true, check = () => {}) =>
    service.save({ value, revision: settings.revision, ...fields }, canEdit, check);
  await assert.rejects(submit({ apiKey: "test-secret" }, false), { code: "API_SETTINGS_FORBIDDEN" });
  await assert.rejects(submit({}, true, () => { throw new Error("revoked"); }), /revoked/);
  const saved = await submit({ apiKey: "test-secret" });
  assert.equal(saved.value.hasApiKey, true);
  assert.ok(!JSON.stringify(saved).includes("test-secret"));
  assert.equal((await submit({})).value.hasApiKey, true);
  assert.equal((await submit({ apiKey: "" })).value.hasApiKey, false);
  await submit({ apiKey: "test-secret" });
  service.taskSummaryService.onProviderChanged = () => { throw new Error("refresh failed"); };
  const changed = await submit({ value: { ...value, baseURL: "https://two.example/v1" } });
  assert.equal(changed.value.hasApiKey, false);
  assert.equal(changed.refreshFailed, true);
  assert.equal(new FoundationModelSettings(path).value.apiKey, "");
});

test("choice parser test merges only supplied overrides and keeps sample identity", async () => {
  const f = fixture();
  const response = await f.dispatch("/settings/choice-parser/test", "POST", { choiceParser: { model: "test" }, agentProxy: { enabled: false } }).result;
  assert.equal(response.status, 200);
  assert.equal(response.body.source, "fixture");
  assert.equal(response.body.confidence, 0);
  assert.ok(response.body.durationMs >= 0);
  assert.deepEqual(f.calls[0][2], { provider: "fixture", enabled: true, model: "test", agentProxy: { enabled: false } });
  assert.match(f.calls[0][1], /Please choose one option/);
  assert.deepEqual(f.calls[0][3], { id: "settings-test", provider: "settings" });
});

test("insufficient parser output and parser errors remain distinct", async () => {
  const f = fixture();
  f.dependencies.parseChoiceStageWithConfiguredParser = async () => ({ options: ["one"] });
  assert.equal((await f.dispatch("/settings/choice-parser/test", "POST").result).status, 422);
  f.dependencies.parseChoiceStageWithConfiguredParser = async () => { throw new Error("unavailable"); };
  assert.deepEqual(await f.dispatch("/settings/choice-parser/test", "POST").result,
    { status: 400, body: { ok: false, error: "unavailable" } });
  assert.equal(f.dispatch("/settings/foundation-model", "GET").handled, false);
  assert.equal(f.dispatch("/other", "POST").handled, false);
});
