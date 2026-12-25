import test from "node:test";
import assert from "node:assert/strict";
import { normalizeNewSessionDefaults, resolveTaskCreationDefaults, shadowCreationDefaults, taskCreationScene } from "../src/utils/newSessionDefaults.mjs";
import { TaskCreationSettingsService } from "../src/application/taskCreationSettingsService.mjs";
import { createAndStartWorkerSession } from "../src/application/taskCreationApplicationService.mjs";
import { AGENT_PROVIDER_CAPABILITIES as C } from "../src/agent-provider/contracts.mjs";

function fixture() {
  let defaults = {};
  let available = true;
  let broken = false;
  const store = { settings: () => ({ newSessionDefaults: defaults }), updateSettings: async (input, check) => {
    check();
    defaults = normalizeNewSessionDefaults({ ...defaults, ...input.newSessionDefaults });
  } };
  const registry = { defaultProviderId: "provider:a", descriptors: () => ["provider:a", "provider:b", "provider:fixed"]
    .map(id => ({ id, displayName: id, secret: "never-return-this", runtime: { home: "/private/home" } })),
  supports: (id, cap) => available && !(id === "provider:fixed" && [C.MODEL_LIST, C.REASONING_SWITCH].includes(cap)) };
  const reads = [];
  const sessions = { listModels: async id => {
    reads.push(id);
    if (broken) throw new Error("/private/credential");
    return { currentModel: "model:default", currentReasoningLevel: "medium", raw: { apiKey: "secret" },
      models: [{ id: "model:new", name: "New", reasoningLevels: ["low", "high", { credentials: "hidden" }],
        serviceTiers: id === "provider:a" ? [{ id: "priority", name: "Fast", credentials: "hidden" }] : [],
        defaultReasoningLevel: "low", credentials: "hidden" }] };
  } };
  const service = new TaskCreationSettingsService({ store, registry, sessions });
  const save = (value, authorize) => service.save({ ...service.current(), value }, authorize);
  return { store, reads, service, save,
    unavailable: () => { available = false; }, breakModels: () => { broken = true; } };
}

test("scene defaults round trip independently, redact tiers and fetch each catalog once per validation", async () => {
  const f = fixture();
  const fast = { providerId: "provider:a", model: "model:new", reasoningLevel: "high", serviceTier: "priority" };
  const other = { providerId: "provider:b", model: "model:new", reasoningLevel: "low" };
  const input = { ...other, scenes: { chat: fast, childTask: fast, shadow: other,
    projectChat: { providerId: "provider:fixed" }, temporaryProcessing: { ...fast, serviceTier: "default" } } };
  const value = await f.service.validate(input);
  assert.deepEqual(f.reads.sort(), ["provider:a", "provider:b"]);
  await f.save(value);
  const result = await f.service.read("provider:a");
  assert.deepEqual(result.models[0].serviceTiers, [{ id: "priority", name: "Fast" }]);
  assert.equal(result.providers[0].supportsServiceTier, true);
  const defaults = f.store.settings().newSessionDefaults;
  assert.deepEqual(result.value, defaults.taskCreation);
  assert.deepEqual(resolveTaskCreationDefaults({}, defaults), { ...other, permissions: result.permissions });
  for (const scene of ["chat", "childTask"]) {
    assert.deepEqual(resolveTaskCreationDefaults({}, defaults, "provider:b", scene), { ...fast, permissions: result.permissions });
    for (const override of [{ providerId: "provider:b" }, { model: "different" }]) {
      const selected = resolveTaskCreationDefaults(override, defaults, null, scene);
      assert.equal(selected.serviceTier, undefined);
      assert.equal(selected.reasoningLevel, null);
    }
    assert.equal(resolveTaskCreationDefaults({ serviceTier: "default" }, defaults, null, scene).serviceTier, "default");
  }
  assert.equal(resolveTaskCreationDefaults({}, defaults, null, "projectChat").providerId, "provider:fixed");
  assert.equal(resolveTaskCreationDefaults({}, defaults, null, "temporaryProcessing").serviceTier, "default");
  assert.equal(taskCreationScene({ parentWorkerSessionId: "one" }), "childTask");
  assert.equal(taskCreationScene({ processing_source: "child_reclamation" }), "temporaryProcessing");
  const owner = { currentModel: fast.model, currentReasoningLevel: fast.reasoningLevel, currentServiceTier: "priority" };
  assert.deepEqual(shadowCreationDefaults(defaults, fast.providerId, owner), other);
  assert.deepEqual(shadowCreationDefaults({}, fast.providerId, owner), fast);
  await assert.rejects(f.save({ providerId: "provider:fixed" }), { code: "INCOMPLETE_SCENE_DEFAULTS" });
  await f.save({ providerId: "provider:fixed", scenes: result.value.scenes });
  assert.deepEqual((await f.service.read()).value.scenes, result.value.scenes);
});

test("rejects invalid scenes and unsupported tiers atomically, preserving unrelated offline settings", async () => {
  const f = fixture();
  const model = { providerId: "provider:b", model: "model:new" };
  for (const scenes of [[], null, { unknown: model }, { shadow: null }, { chat: { ...model, apiKey: "hidden" } },
    { chat: { ...model, serviceTier: "fast" } }, { childTask: { ...model, serviceTier: "priority" } },
    { projectChat: { providerId: "provider:a", serviceTier: "priority" } }, { chat: { ...model, serviceTier: "turbo" } }]) {
    await assert.rejects(f.save({ providerId: "provider:fixed", scenes }));
    assert.equal(f.store.settings().newSessionDefaults.taskCreation, undefined);
  }
  await f.save({ scenes: { chat: model } });
  f.breakModels();
  await f.save({ scenes: { chat: model, shadow: { providerId: "provider:fixed" } } });
  assert.equal((await f.service.read()).value.scenes.chat.model, model.model);
});

test("defaults stay Provider neutral, normalize and do not leak across explicit overrides", () => {
  const defaults = { taskCreation: { providerId: "provider:b", model: "model:new", reasoningLevel: "high" } };
  assert.deepEqual(resolveTaskCreationDefaults({}, defaults, "provider:a"), defaults.taskCreation);
  assert.deepEqual(resolveTaskCreationDefaults({ providerId: "provider:a" }, defaults),
    { providerId: "provider:a", model: null, reasoningLevel: null });
  assert.deepEqual(resolveTaskCreationDefaults({ model: "model:other" }, defaults),
    { providerId: "provider:b", model: "model:other", reasoningLevel: null });
  assert.equal(resolveTaskCreationDefaults({ reasoningLevel: "low" }, defaults).reasoningLevel, "low");
  assert.equal(normalizeNewSessionDefaults({ taskCreation: { ...defaults.taskCreation, reasoningLevel: " HIGH " } }).taskCreation.reasoningLevel, "high");
});

test("settings persist in shared backend and catalog is a closed redacted projection", async () => {
  const f = fixture();
  const saved = await f.save({ providerId: "provider:b", model: "model:new", reasoningLevel: "high" });
  assert.deepEqual(saved.value, f.store.settings().newSessionDefaults.taskCreation);
  assert.equal((await f.service.read()).selectedProviderId, null);
  assert.equal((await f.service.read("provider:b")).selectedProviderId, "provider:b");
  const json = JSON.stringify(saved);
  for (const secret of ["never-return-this", "/private", "apiKey", "credentials", "runtime"]) assert.equal(json.includes(secret), false);
  await f.save({});
  assert.deepEqual((await f.service.read()).value, { providerId: null, model: null, reasoningLevel: null });
});

test("invalid settings do not write and unavailable catalogs preserve saved selections", async () => {
  const f = fixture();
  for (const input of [{ providerId: "unknown" }, { providerId: "provider:a", model: "bad" },
    { providerId: "provider:a", model: "model:new", reasoningLevel: "max" },
    { providerId: "provider:fixed", model: "model:new" }, { model: "model:new" },
    { providerId: "provider:a", reasoningLevel: "high" }, { providerId: "provider:a", apiKey: "secret" }]) {
    await assert.rejects(f.save(input));
    assert.equal(f.store.settings().newSessionDefaults.taskCreation, undefined);
  }
  await f.save({ providerId: "provider:a", model: "model:new", reasoningLevel: "high" });
  f.breakModels();
  const read = await f.service.read("provider:a");
  assert.equal(read.modelError, "MODEL_CATALOG_UNAVAILABLE");
  assert.equal(read.value.model, "model:new");
  await assert.rejects(f.save({ ...read.value, model: "model:other" }), { code: "MODEL_CATALOG_UNAVAILABLE" });
});

test("capability-limited Provider supports default model and authorization is rechecked before write", async () => {
  const f = fixture();
  await f.save({ providerId: "provider:fixed" });
  const before = f.store.settings().newSessionDefaults;
  await assert.rejects(f.save({ providerId: "provider:a" }, () => { throw new Error("revoked"); }), /revoked/);
  assert.equal(f.store.settings().newSessionDefaults, before);
  f.unavailable();
  await assert.rejects(f.save({ providerId: "provider:a" }), { code: "PROVIDER_CAPABILITY_UNAVAILABLE" });
});

test("Development preview reads settings without starting Provider operations and denies writes", async () => {
  let modelCalls = 0, writes = 0;
  const service = new TaskCreationSettingsService({ readOnly: true,
    store: { settings: () => ({ newSessionDefaults: {} }), updateSettings: async () => { writes++; } },
    registry: { defaultProviderId: "provider:a", descriptors: () => [{ id: "provider:a", displayName: "A" }], supports: () => true },
    sessions: { listModels: async () => { modelCalls++; return { models: [] }; } } });
  const value = await service.read();
  assert.equal(value.readOnly, true);
  assert.equal(modelCalls, 0);
  await assert.rejects(service.save({ providerId: "provider:a" }), { code: "DEVELOPMENT_PREVIEW_READ_ONLY", status: 403 });
  assert.equal(writes, 0);
});

test("common Task creation applies configured runtime for every Provider without changing existing Sessions", async () => {
  for (const providerId of ["codex-app-server", "claude-sdk", "openclacky"]) {
    let task = null, command = null;
    const saved = { providerId, model: "chosen-model", reasoningLevel: "high" };
    const store = { settings: () => ({ newSessionDefaults: { taskCreation: saved } }),
      getWorkerSession: () => task, getSession: id => ({ id, workerSessionId: task.id, logicalSessionId: task.id, projectId: task.projectId }),
      markWorkerSessionCreationPending(id, target) {
        assert.equal(id, task.id);
        assert.equal(target.requestedTitle, task.title);
        return Object.assign(task, { creation_state: "pending" });
      },
      readWorkerSessionCreationPair(id, sessionId) {
        assert.equal(id, task.id);
        assert.equal(sessionId, task.legacy_session_id);
        return { task, session: store.getSession(sessionId) };
      },
      commitWorkerSessionCreationReady(id, sessionId) {
        const pair = store.readWorkerSessionCreationPair(id, sessionId);
        const changed = task.creation_state !== "ready";
        task.creation_state = "ready";
        return { ...pair, changed };
      },
      recordWorkerSessionCreationFailure: (_id, { code }) => assert.fail(`Unexpected creation failure: ${code}`) };
    const projectService = { store, createWorkerSession: input => (task = { ...input, project_id: input.projectId, role_id: input.mainAgentId, ownership_revision: 1 }), getWorkerSession: () => task };
    const options = { projectService, settings: store.settings, taskInput: { projectId: "work:one", title: "New", mainAgentId: "agent:one" }, sourceSessionId: "session:source",
      idempotencyKey: "test", startProjectSession: async input => { command = input; task.legacy_session_id = input.workerSessionId; return { status: "ready", session: store.getSession(task.legacy_session_id) }; } };
    await createAndStartWorkerSession(options);
    assert.equal(command.providerId, saved.providerId);
    assert.equal(command.model, saved.model);
    assert.equal(command.reasoningLevel, saved.reasoningLevel);
    task.legacy_session_id = "session:existing";
    command = null;
    await createAndStartWorkerSession(options);
    assert.equal(command, null);
  }
});

test("device, task and child permissions are independent and stale or malformed edits cannot overwrite them", async () => {
  const f = fixture();
  const old = f.service.current();
  const read = { sandbox: "read-only", approvalPolicy: "on-request" };
  const full = { sandbox: "danger-full-access", approvalPolicy: "never" };
  const saved = await f.service.save({ ...old, permissions: read, permissionOverrides: { task: full, chat: old.permissions } });
  assert.equal(saved.schemaVersion, 2);
  assert.deepEqual(saved.permissions, read);
  const defaults = f.store.settings().newSessionDefaults;
  assert.deepEqual(resolveTaskCreationDefaults({}, defaults).permissions, full);
  assert.deepEqual(resolveTaskCreationDefaults({}, defaults, null, "chat").permissions, old.permissions);
  for (const kind of ["projectChat", "childTask", "temporaryProcessing"]) {
    assert.deepEqual(resolveTaskCreationDefaults({}, defaults, null, kind).permissions, read);
  }
  assert.deepEqual(shadowCreationDefaults(defaults, "provider:a", { ...read }).sandbox, "read-only");
  assert.deepEqual(f.reads, []);
  await assert.rejects(f.service.save(old), { code: "SETTINGS_CHANGED" });
  await assert.rejects(f.service.save(old.value), { code: "INVALID_TASK_DEFAULTS" });
  for (const permissionOverrides of [{ shadow: full }, { other: full }, { chat: { ...read, approvalPolicy: "never" } }]) {
    await assert.rejects(f.service.save({ ...f.service.current(), permissionOverrides }), { code: "INVALID_PERMISSIONS" });
  }
  assert.equal(f.service.current().revision, saved.revision);
  await f.service.save({ ...f.service.current(), permissionOverrides: {} });
  assert.deepEqual(resolveTaskCreationDefaults({}, f.store.settings().newSessionDefaults).permissions, read);
});

test("concurrent settings writes compare the base inside the same writer and do not publish a failed write", async () => {
  const { StoreSettings } = await import("../src/store/storeSettings.mjs");
  const config = {};
  let fail = false, writes = 0;
  const f = fixture();
  const store = new StoreSettings({ getConfiguration: () => config, getDataRoot: () => "/unused",
    writeConfig: async next => { writes++; assert.notEqual(config.newSessionDefaults, next.newSessionDefaults);
      if (fail) throw new Error("write failed"); } });
  f.service.store = store;
  const old = f.service.current();
  const update = { ...old, permissions: { sandbox: "read-only", approvalPolicy: "on-request" } };
  const results = await Promise.allSettled([f.service.save(update), f.service.save(update)]);
  assert.deepEqual(results.map(result => result.reason?.code ?? result.status), ["fulfilled", "SETTINGS_CHANGED"]);
  assert.equal(writes, 1);
  fail = true;
  await assert.rejects(f.service.save({ ...f.service.current(), permissions: old.permissions }), /write failed/);
  assert.deepEqual(f.service.current().permissions, update.permissions);
});
