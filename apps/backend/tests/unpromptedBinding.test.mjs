import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAutomaticSessionRecovery } from "../src/application/automaticSessionRecovery.mjs";
import { SessionBindingReadinessProbe } from "../src/application/sessionBindingReadinessProbe.mjs";
import { createSessionRecoveryComposition } from "../src/agent-provider/bootstrap/sessionRecoveryComposition.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { AsyncCorptieStore } from "../src/store/asyncCorptieStore.mjs";
import { messageDomainHandlers } from "../src/store/messageDomainCommands.mjs";

const providerId = "codex-app-server", logicalSessionId = "logical:first", sessionId = "session:first";
const triggerDeliveryId = "delivery:first", missingBindingId = "binding:original";
const request = { providerId, logicalSessionId, triggerDeliveryId, missingBindingId };
const options = { reuseReady: true, logicalSessionId, triggerDeliveryId };
const missing = () => Object.assign(new Error("No persisted thread"), {
  code: "PROVIDER_SESSION_UNAVAILABLE", safeToRetry: true, dispatchState: "not_sent", canRecreateUnprompted: true
});

function desiredTools({ binding, desiredDomains }) {
  return {
    logicalSessionId, providerBindingId: binding.providerBindingId, status: "stale",
    desiredVersion: "v1", desiredCatalogVersion: "catalog", appliedDomains: [],
    desiredDomains: desiredDomains.map(domainId => ({ domainId })),
    exposurePlan: { capabilityRevision: "codex:1", exposurePlanHash: "plan", providerDefinitionsHash: "defs",
      providerDefinitions: [], surface: "generated_authenticated_mcp", refreshMode: "generated_mcp_refresh" }
  };
}

async function fixture(t, { queued = true, source = providerId } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "corptie-first-send-"));
  const store = new CorptieStore({ dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json"),
    dataRoot: directory, manageProcessEnvironment: false });
  t.after(async () => { await store.close(); await rm(directory, { recursive: true, force: true }); });
  await store.initialize({ resolveDataPath: false, initializeRuntimeIndexes: false });
  const agentId = "agent:first";
  store.createAgent({ id: agentId, name: "Agent", role: "independentContributor" });
  const projectId = "project:first";
  store.createProject({ id: projectId, name: "Project" });
  store.upsertSession({ id: sessionId, title: "First", agentId, agent: "Agent", projectId, sessionKind: "projectChat",
    provider: source, status: "complete", external: { provider: source, source: "corptie", sessionId: "old",
      threadId: "old", currentModel: "model", currentReasoningLevel: "high", sandbox: "read-only", approvalPolicy: "never" } });
  const { activeBinding: binding } = store.createLogicalSessionRoute({ logicalSessionId, legacySessionId: sessionId,
    providerId: source, providerThreadId: "old", providerSessionId: "old", bindingId: missingBindingId, boundCwd: directory,
    permissionSnapshot: { sandboxPolicy: { type: "read-only" }, approvalPolicy: "never", runtimeWorkspaceRoots: [directory] } });
  store.appendSessionEvent({ sessionId, eventId: "start", type: "SessionStarted", payload: {} });
  const enqueue = key => store.createUserMessageDelivery({ deliveryId: "delivery:" + key, messageId: "message:" + key,
    agentId, sessionId, binding, text: "Synthetic message", source: { type: "desktop" } });
  if (queued) enqueue("first");
  const calls = [], changes = [], deleted = [];
  const resolveReference = () => {
    const route = store.getLogicalSession(logicalSessionId);
    return { ...route.activeBinding, sessionId, metadata: { session: store.getSession(sessionId), logicalRoute: route } };
  };
  const creation = {
    async createSessionForRouteTransition(provider, input, context) {
      assert.equal(store.db.database.isTransaction, false);
      calls.push({ provider, input, context });
      return { id: "new", external: { threadId: "new", sessionId: "new", cwd: directory } };
    }
  };
  const coordinator = createSessionRecoveryComposition({
    store, withRouteWrite: (id, write) => probe.withRouteWrite(id, write),
    agentProviderRegistry: {
      get: () => assert.fail("ordinary first send must never enter the replay planner"),
      invoke: (_provider, _action, ref) => deleted.push(ref.providerSessionId)
    },
    toolHostService: { prepareSession: async () => ({ providerAttachment: {} }) },
    sessionApplicationService: creation,
    prospectiveToolHostBinding: ({ binding }) => ({ ...binding, providerBindingId: binding.bindingId }),
    toolHostMaterializationCoordinator: { prepareDesiredReplacement: desiredTools },
    runBackgroundAgent: () => assert.fail("unexpected model call"), emitEvent: () => assert.fail("unexpected recovery event")
  });
  const probe = new SessionBindingReadinessProbe({
    resolveReference, probe: async (_id, _context, current) => {
      if (current.providerSessionId === "old") throw missing();
      return { ready: true };
    },
    recoverMissing: createAutomaticSessionRecovery({ resolveReference, recover: input => coordinator.recover(input) }),
    onChanged: id => changes.push(id)
  });
  return { store, creation, probe, coordinator, resolveReference, directory, enqueue, calls, changes, deleted };
}

test("explicit preparation restores a switched empty chat without replay, a delivery or an initial turn", async t => {
  const source = "claude-sdk";
  const f = await fixture(t, { queued: false, source });
  const { store, probe } = f;
  const transitionId = "switch:empty";
  store.beginWorkspaceTransition({ transitionId, logicalSessionId, transitionKind: "provider",
    targetProviderId: providerId, sourceRoutingVersion: 1, phase: "preflighting" });
  store.appendSessionEvent({ sessionId, eventId: "switch", type: "ProviderSwitchPending", payload: {} });
  store.commitWorkspaceTransition(transitionId, { providerId, providerThreadId: "switched", providerSessionId: "switched",
    boundCwd: f.directory, providerMetadata: { switchedFromProviderId: source, toolDelivery: "restricted_gateway" },
    sessionProjection: { status: "complete", external: { source: "corptie", cwd: f.directory } } });
  store.appendSessionEvent({ sessionId, eventId: "done", type: "ProviderSwitched", payload: {} });
  probe.probe = async (_id, _context, ref) => {
    if (ref.providerSessionId === "switched") throw missing();
    return { ready: true };
  };
  assert.equal((await probe.warmForOpen(sessionId)).ready, false);
  assert.equal((await probe.verify(sessionId)).needsRecovery, true);
  assert.equal(f.calls.length, 0);
  const result = await probe.preparations.verify(sessionId);
  assert.equal(result.ready, true, JSON.stringify(result));
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].input.recoveryContext, undefined);
  assert.equal(f.calls[0].input.metadata.recoveryAttemptId, undefined);
  assert.equal(f.resolveReference().providerSessionId, "new");
  assert.equal(f.resolveReference().routingVersion, 3);
  for (const table of ["session_formal_messages", "message_deliveries", "session_turns", "session_recovery_attempts"]) {
    assert.equal(store.selectOne(`SELECT COUNT(*) n FROM ${table}`).n, 0);
  }
});

test("empty preparation stops without replay when a delivery or history already exists", async t => {
  for (const queued of [true, false]) {
    const f = await fixture(t, { queued });
    if (!queued) f.store.appendSessionEvent({ sessionId, eventId: "prior", type: "assistant.message.completed", payload: {} });
    assert.equal((await f.probe.preparations.verify(sessionId)).ready, false);
    assert.equal(f.calls.length, 0);
    assert.equal(f.resolveReference().bindingId, missingBindingId);
  }
});

test("first queued message replaces an unprompted thread once, without replay or intermediate writes", async t => {
  const f = await fixture(t);
  const { store, probe, calls, changes, directory } = f;
  f.enqueue("second");
  // Historical failures must not force replay or a retry of the old journal.
  const previous = store.freezeSessionRecoveryAttempt({ logicalSessionId, triggerDeliveryId, attemptId: "old-failure",
    idempotencyKey: "missing-thread-recovery:" + missingBindingId, capabilityRevision: "legacy" });
  store.saveSessionRecoveryManifest(previous.attemptId, { entries: [] }, "old-hash");
  store.failSessionRecoveryAttempt(previous.attemptId, "SESSION_RECOVERY_FAILED", "offline");
  const sql = [], measure = store.db.measure.bind(store.db);
  store.db.measure = (query, ...rest) => { sql.push(query.trim()); return measure(query, ...rest); };
  assert.equal((await probe.warmForOpen(sessionId)).ready, false);
  assert.equal(calls.length, 0);
  const results = await Promise.all([probe.verify(sessionId, options), probe.verify(logicalSessionId, options)]);
  assert.equal(results[0].ready, true, JSON.stringify(results));
  assert.equal(results[0].recoveredBindingId, results[1].recoveredBindingId);
  assert.equal(calls.length, 1);
  const { input, context } = calls[0];
  assert.equal(input.cwd, directory);
  assert.equal(input.sessionKind, "projectChat");
  assert.equal(context.projectId, "project:first");
  assert.deepEqual(input.runtimeWorkspaceRoots, [directory]);
  assert.equal(input.model, "model");
  assert.equal(input.reasoningLevel, "high");
  assert.equal(input.sandbox, "read-only");
  assert.equal(input.approvalPolicy, "never");
  assert.equal(input.metadata.recoveryAttemptId, undefined);
  assert.equal(input.recoveryContext, undefined);
  assert.equal(context.deferSessionBinding, true);
  assert.deepEqual(changes, []);
  assert.deepEqual(f.deleted, []);
  assert.equal(sql.filter(q => /^BEGIN/i.test(q)).length, 1);
  assert.equal(sql.filter(q => /^(INSERT|UPDATE|DELETE)/i.test(q)).length, 6);
  assert.equal(sql.some(q => /^(INSERT|UPDATE|DELETE).*session_recovery/i.test(q)), false);
  const ref = f.resolveReference();
  assert.equal(ref.routingVersion, 2);
  assert.equal(ref.bindingGeneration, 2);
  assert.equal(ref.parentBindingId, null);
  assert.equal(ref.providerSessionId, "new");
  assert.equal(ref.metadata.session.rawStatus.threadId, "new");
  assert.equal(ref.metadata.session.rawStatus.currentModel, "model");
  assert.equal(ref.metadata.session.rawStatus.source, "corptie");
  assert.equal(store.getAgentSessionBinding(missingBindingId).state, "superseded");
  assert.equal(store.getSessionToolCatalogMaterialization(logicalSessionId, ref.bindingId).status, "stale");
  assert.equal(store.getSessionRecoveryAttempt(previous.attemptId).state, "failed");
  assert.equal(store.listSessionRecoveryAttempts(logicalSessionId).length, 1);
  for (const id of [triggerDeliveryId, "delivery:second"]) {
    const delivery = store.getMessageDelivery(id);
    assert.equal(delivery.bindingId, ref.bindingId);
    assert.equal(delivery.attemptCount, 0);
  }
  sql.length = 0;
  assert.equal((await probe.verify(sessionId, options)).cached, true);
  assert.equal(sql.some(q => /session_recovery_attempts|FROM session_events|^BEGIN/i.test(q)), false);
  const claim = () => messageDomainHandlers.beginMessageDispatch(store, {
    sessionId, deliveryId: triggerDeliveryId, reference: ref, startedAt: new Date().toISOString(), rerouteUnsent: true
  });
  assert.equal(claim().allowed, true);
  assert.equal(claim().allowed, false);
  assert.equal(store.getMessageDelivery(triggerDeliveryId).attemptCount, 1);
});

test("no delivery, timeout or lost writer acknowledgement can never delete or resubmit a thread", async t => {
  const f = await fixture(t);
  assert.equal((await f.probe.verify(sessionId)).ready, false);
  assert.equal(f.calls.length, 0);
  f.probe.probe = async () => { throw Object.assign(new Error("offline"), { code: "PROVIDER_RPC_TIMEOUT" }); };
  assert.equal((await f.probe.verify(sessionId, options)).ready, false);
  assert.equal(f.calls.length, 0);
  f.probe.probe = async () => { throw missing(); };
  const commit = f.store.commitUnpromptedBinding.bind(f.store);
  f.store.commitUnpromptedBinding = input => {
    commit(input);
    throw Object.assign(new Error("writer response lost"), { outcome: "unknown" });
  };
  assert.equal((await f.probe.verify(sessionId, options)).ready, false);
  assert.equal(f.resolveReference().providerSessionId, "new");
  assert.deepEqual(f.deleted, []);
  assert.equal(f.store.getMessageDelivery(triggerDeliveryId).attemptCount, 0);
});

test("failed creation has no recovery writes and cannot poison the old binding", async t => {
  const f = await fixture(t);
  f.creation.createSessionForRouteTransition = async () => { throw new Error("offline"); };
  const before = f.store.db.database.prepare("SELECT total_changes() AS n").get().n;
  const result = await f.probe.verify(sessionId, options);
  assert.equal(result.ready, false);
  assert.match(result.readiness.message, /尚未发送/);
  assert.equal(f.store.db.database.prepare("SELECT total_changes() AS n").get().n, before);
  assert.deepEqual(f.changes, []);
  assert.equal(f.resolveReference().bindingId, missingBindingId);
  assert.equal(f.store.getMessageDelivery(triggerDeliveryId).attemptCount, 0);
});

test("a late pending Provider receipt aborts the swap before commit and never redispatches", async t => {
  const f = await fixture(t);
  const create = f.creation.createSessionForRouteTransition;
  f.creation.createSessionForRouteTransition = (...args) => {
    f.store.db.run("UPDATE message_deliveries SET pending_provider_turn_id='late' WHERE delivery_id=?", [triggerDeliveryId]);
    return create(...args);
  };
  assert.equal((await f.probe.verify(sessionId, options)).ready, false);
  assert.equal(f.resolveReference().providerSessionId, "old");
  assert.deepEqual(f.deleted, ["new"]);
  assert.equal(f.store.getMessageDelivery(triggerDeliveryId).pendingProviderTurnId, "late");
});

test("a failed tool validation rolls back the entire binding swap", async t => {
  const f = await fixture(t);
  const expected = f.store.readUnpromptedBinding(request);
  assert.ok(expected);
  assert.throws(() => f.store.commitUnpromptedBinding({ expected, expectedSourceBindingId: missingBindingId,
    replacement: { providerSessionId: "new", providerThreadId: "new", bindingId: "binding:new" }
  }), { code: "PROVIDER_TOOL_MATERIALIZATION_REQUIRED" });
  assert.equal(f.resolveReference().bindingId, missingBindingId);
  assert.equal(f.store.getMessageDelivery(triggerDeliveryId).bindingId, missingBindingId);
  assert.equal(f.store.listProviderThreadBindings(logicalSessionId).length, 1);
});

test("no Turn rows alone cannot prove an empty conversation", async t => {
  const { store } = await fixture(t);
  assert.ok(store.readUnpromptedBinding(request));
  store.db.run("UPDATE provider_thread_bindings SET parent_binding_id='binding:parent' WHERE binding_id=?", [missingBindingId]);
  assert.equal(store.readUnpromptedBinding(request), null);
  store.db.run("UPDATE provider_thread_bindings SET parent_binding_id=NULL WHERE binding_id=?", [missingBindingId]);
  store.appendSessionEvent({ sessionId, eventId: "prior", type: "assistant.message.completed", payload: { text: "history" } });
  assert.equal(store.readUnpromptedBinding(request), null);
});

test("a changed permission or a different workspace prevents activation", async t => {
  const f = await fixture(t);
  const original = f.creation.createSessionForRouteTransition;
  f.creation.createSessionForRouteTransition = (...args) => {
    f.store.db.run("UPDATE provider_thread_bindings SET permission_snapshot_json='{}' WHERE binding_id=?", [missingBindingId]);
    return original(...args);
  };
  assert.equal((await f.probe.verify(sessionId, options)).ready, false);
  assert.equal(f.resolveReference().providerSessionId, "old");
  assert.deepEqual(f.deleted, ["new"]);
  const other = await fixture(t);
  other.creation.createSessionForRouteTransition = async () => ({ id: "other", external: { cwd: "/different" } });
  assert.equal((await other.probe.verify(sessionId, options)).ready, false);
  assert.equal(other.resolveReference().providerSessionId, "old");
  assert.deepEqual(other.deleted, ["other"]);
});

test("missing evidence, an orphaned user event or unrelated running work cannot qualify", async t => {
  const { store } = await fixture(t);
  store.db.run("UPDATE agent_operations SET status='running' WHERE session_id=?", [sessionId]);
  assert.ok(store.readUnpromptedBinding(request));
  store.db.run("UPDATE agent_operations SET source_json='{}' WHERE session_id=?", [sessionId]);
  assert.throws(() => store.readUnpromptedBinding(request), { code: "PROVIDER_RESUME_OUTCOME_UNKNOWN" });
  store.db.run("UPDATE agent_operations SET status='failed' WHERE session_id=?", [sessionId]);
  store.db.run("UPDATE message_deliveries SET attempt_count=1 WHERE delivery_id=?", [triggerDeliveryId]);
  assert.throws(() => store.readUnpromptedBinding(request), { code: "PROVIDER_RESUME_OUTCOME_UNKNOWN" });
  store.db.run("UPDATE message_deliveries SET attempt_count=0 WHERE delivery_id=?", [triggerDeliveryId]);
  store.appendSessionEvent({ sessionId, eventId: "user-message:missing", type: "SessionUserMessageCreated",
    payload: { message: { id: "missing" }, deliveryId: "gone" } });
  assert.equal(store.readUnpromptedBinding(request), null);
});

test("only a new unsent delivery moves, previous failures remain untouched", async t => {
  const f = await fixture(t);
  f.store.db.run("UPDATE message_deliveries SET status='failed', last_error='SESSION_NOT_READY' WHERE delivery_id=?", [triggerDeliveryId]);
  f.store.db.run("UPDATE agent_operations SET status='failed' WHERE session_id=?", [sessionId]);
  f.store.appendSessionEvent({ sessionId, eventId: "old-failure", type: "AgentWorkFailed", payload: {} });
  f.enqueue("next");
  const result = await f.probe.verify(sessionId, { ...options, triggerDeliveryId: "delivery:next" });
  assert.equal(result.ready, true, JSON.stringify(result));
  assert.equal(f.store.getMessageDelivery(triggerDeliveryId).status, "failed");
  assert.equal(f.store.getMessageDelivery(triggerDeliveryId).bindingId, missingBindingId);
  assert.equal(f.store.getMessageDelivery("delivery:next").bindingId, result.recoveredBindingId);
  assert.equal(f.calls.length, 1);
});

test("the real database worker commits one compact receipt and retains the desired tool domains", async t => {
  const { store, directory } = await fixture(t);
  store.writeSessionToolCatalogDesired(desiredTools({
    binding: { providerBindingId: missingBindingId }, desiredDomains: ["artifacts"]
  }));
  const worker = new AsyncCorptieStore({ dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json"),
    dataRoot: directory, readConcurrency: 1, writeConcurrency: 1 });
  try {
    await worker.initialize();
    const expected = await worker.readUnpromptedBinding(request);
    assert.deepEqual(expected.toolCatalog.desiredDomains, [{ domainId: "artifacts" }]);
    const bindingId = "binding:new";
    const result = await worker.commitUnpromptedBinding({
      expected, expectedSourceBindingId: missingBindingId, replacement: { providerThreadId: "new", providerSessionId: "new", bindingId },
      toolMaterialization: desiredTools({ binding: { providerBindingId: bindingId }, desiredDomains: ["artifacts"] })
    });
    assert.deepEqual(result, { state: "committed", sessionId, bindingId });
    const receipts = store.db.all("SELECT method, result_json FROM store_write_receipts");
    assert.deepEqual(receipts.map(row => row.method), ["commitUnpromptedBinding"]);
    assert.deepEqual(JSON.parse(receipts[0].result_json), { value: result });
    assert.equal((await worker.getMessageDelivery(triggerDeliveryId)).bindingId, bindingId);
    assert.deepEqual(store.getSessionToolCatalogMaterialization(logicalSessionId, bindingId).desiredDomains, expected.toolCatalog.desiredDomains);
  } finally { await worker.close(); }
});

test("a lost SQLite receipt cannot justify deleting a possibly committed thread", async t => {
  const f = await fixture(t);
  f.store.commitUnpromptedBinding = () => { throw Object.assign(new Error("no receipt"), { code: "STORE_UNAVAILABLE" }); };
  assert.equal((await f.probe.verify(sessionId, options)).ready, false);
  assert.deepEqual(f.deleted, []);
  assert.equal(f.store.getMessageDelivery(triggerDeliveryId).attemptCount, 0);
});
