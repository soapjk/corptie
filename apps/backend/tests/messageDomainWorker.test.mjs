import { sessionPermissionRevision } from "../src/contracts/sessionPermissions.mjs";
import { prepareLegacySchemaFixture } from "./helpers/legacySchemaFixture.mjs";
import { ConversationPersistence, writeConversationFact } from "../src/application/conversationPersistence.mjs";
import { createClaudeAcpProvider } from "../src/agent-provider/providers/claudeAcpProvider.mjs";
import { AgentProviderRegistry } from "../src/agent-provider/agentProviderRegistry.mjs";
import { DatabaseSync } from "node:sqlite";
import { SessionBindingReadinessProbe } from "../src/application/sessionBindingReadinessProbe.mjs";
import { createStateSyncPublisher, routeLiveProviderTerminal } from "../src/application/stateSyncPublisher.mjs";
import { handleStateSyncHttpRequest } from "../src/application/stateSyncHttpApi.mjs";

import { createClaudeNotificationReceiver } from "../src/adapters/claudeNotificationReceiver.mjs";
import { AsyncProviderEventIngestionService } from "../src/application/asyncProviderEventIngestionService.mjs";
import { AsyncSessionChannelService } from "../src/application/asyncCoordinationServices.mjs";
import { FeishuGatewayManager } from "../src/feishu/feishuGatewayManager.mjs";
import { McpInteractionBroker } from "../src/application/mcpInteractionBroker.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { once, EventEmitter } from "node:events";
import { WebSocket } from "ws";
import { ClientDeviceGateway } from "../src/application/clientDeviceGateway.mjs";
import { sessionSyncRequestId, SessionSyncSocketServer } from "../src/application/sessionSyncSocket.mjs";
import { createSessionInteractionCommands } from "../src/application/sessionInteractionCommands.mjs";
import { ClientSessionAPI } from "../src/application/clientSessionAPI.mjs";
import { ClientReadAPI } from "../src/application/clientReadAPI.mjs";
import { createCodexSessionCommands } from "../src/adapters/codexSessionCommands.mjs";
import { createSessionApplicationComposition } from "../src/application/sessionApplicationComposition.mjs";
import { AsyncSessionContextReferenceService } from "../src/application/asyncSessionContextReferenceService.mjs";
import { AsyncMemoryRecallService } from "../src/application/asyncMemoryRecallService.mjs";
import { HubService } from "../src/application/hubService.mjs";
import { createPublishedSessionContexts } from "../src/application/publishedSessionContexts.mjs";
import { createRuntimeAgentWorkQueue } from "../src/runtime/runtimeAgentWorkQueue.mjs";
import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CollaborationCore } from "../src/collaboration/collaborationCore.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ProviderEventProjector } from "../src/application/providerEventProjector.mjs";
import { recoverStartupExecutionOffMainThread } from "../src/store/startupExecutionRecoveryRunner.mjs";
import { reconcileStartupQueue } from "../src/application/backendStartupMaintenance.mjs";
import { AsyncSessionAbilityPreferences } from "../src/application/asyncSessionAbilityPreferences.mjs";
import { AsyncCorptieStore } from "../src/store/asyncCorptieStore.mjs";
import { createSessionMessageOperation } from "../src/application/sessionMessageOperation.mjs";

async function fixture(options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "corptie-message-domain-"));
  const paths = { dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json"), dataRoot: directory };
  // Bootstrap existing repository fixtures, then relinquish that connection.
  // Every operation under test uses the real central asynchronous Store.
  const seed = new CorptieStore(paths);
  let store;
  try {
    await seed.initialize();
    if (options.mentionSkill) seed.createRegistrySkill({ id: "skill:one", name: "One", source: directory });
    if (options.mentionMcp) {
      const now = new Date().toISOString();
      seed.db.run(`INSERT INTO mcp_server_registry
        (server_id,name,url,transport,enabled,tool_count,verified_at,created_at,updated_at,source_kind)
        VALUES ('mcp:one','Computer Use','https://example.test/mcp','http',1,0,'',?,?,'direct')`, [now, now]);
    }
    seed.createAgent({ id: "agent", name: "Agent", role: "independentContributor" });
    seed.upsertSession({ id: "session", title: "Messages", agentId: "agent", agent: "Agent", provider: "provider:test", status: "complete" });
    const route = seed.createLogicalSessionRoute({ logicalSessionId: "logical", legacySessionId: "session", bindingId: "binding",
      providerThreadId: "native", providerId: "provider:test", providerSessionId: "native", boundCwd: directory });
    if (options.interactive) {
      seed.upsertTimelineItemProjection("session",{id:"plan",bindingId:"binding",turnId:"turn",type:"agentMessage",
        presentationRole:"final_answer",status:"completed",turnStatus:"completed",
        text:'今日训练\n```corptie-ui\n{"type":"progress","version":1,"title":"训练","unit":"组","target":3,"items":[{"name":"引体向上"},{"name":"俯卧撑"}]}\n```'});
      seed.upsertSessionTurn({sessionId:"session",bindingId:"binding",routingVersion:1,turnId:"turn",
        executionStatus:"completed",finalItemId:"plan"});
    }
    if (options.bindRole) new CollaborationCore(seed).bindSession({ agentId: "agent", sessionId: "session" });
    if (options.claimedMessage) {
      const id = options.claimedMessage;
      seed.createUserMessageDelivery({ deliveryId: `delivery:${id}`, messageId: `message:${id}`, sessionId: "session", binding: route.activeBinding,
        agentId: "agent", text: id, content: { text: id, images: [] }, source: { type: "desktop", messageContent: { text: id, images: [] } } });
      seed.claimAgentTask(`message:${id}`);
    }
    if (options.missingReceipt) {
      seed.db.run("UPDATE agent_operations SET execution_evidence_json=? WHERE operation_id=?",
        [JSON.stringify({ restartRecovery: { state: "awaiting_provider_receipt" } }), "message:old"]);
      seed.updateMessageDelivery("delivery:old", { status: "failed", attemptCount: 1, lastError: "PROVIDER_RECEIPT_MISSING" });
    }
    if (options.recovery) seed.db.run("UPDATE logical_sessions SET transition_state='sessionRecovery' WHERE logical_session_id='logical'");
    if (options.legacyCommandSchema) seed.db.run(`CREATE TABLE client_command_receipts (
      device_id TEXT NOT NULL, request_id TEXT NOT NULL, session_id TEXT NOT NULL,
      kind TEXT NOT NULL, payload_hash TEXT NOT NULL, status TEXT NOT NULL,
      error_code TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(device_id, request_id))`);
    for (let i = 0; i < (options.pairCount ?? 0); i++) {
      const sessionId = "session-" + i, native = "native-" + i;
      seed.upsertSession({id:sessionId, sessionKind:"assistantChat", title:"Pair", agentId:"agent", agent:"Agent", provider:"claude-sdk", status:"complete"});
      seed.createLogicalSessionRoute({logicalSessionId:"logical-" + i, legacySessionId:sessionId, bindingId:"binding-" + i,
        providerThreadId:native, providerId:"claude-sdk", providerSessionId:native, boundCwd:directory});
      new CollaborationCore(seed).bindSession({agentId:"agent", sessionId});
    }
    await seed.close();
    store = new AsyncCorptieStore({ ...paths, readConcurrency: 1, startupTimeoutMs: 10000,
      ...(options.writerGate || options.sqlCounts ? { createWorker: workerData => testWorkerAt(
        new URL("./fixtures/messageDomainDelayedAcknowledgementWorker.mjs", import.meta.url)
      )({ ...workerData, writerGate: options.writerGate, sqlCounts: options.sqlCounts }) } : {}),
      ...(options.fault ? { createWorker: testWorkerAt(new URL("./fixtures/messageDomainDelayedAcknowledgementWorker.mjs", import.meta.url)),
        writeTimeoutMs: 250, config: { messageDomainTestFault: options.fault } } : {}) });
    await store.initialize();
    await store.initializeReliableMessageSchema();
    const binding = route.activeBinding;
    const reference = { sessionId: "session", logicalSessionId: "logical", ...binding };
    const input = id => ({ deliveryId: `delivery:${id}`, messageId: `message:${id}`, sessionId: "session", binding,
      agentId: "agent", text: id, content: { text: id, images: [] }, source: { type: "desktop" } });
    return { store, paths, input, reference, close: async () => {
      await store.close(); await rm(directory, { recursive: true, force: true });
    } };
  } catch (error) {
    await seed.close().catch(() => {}); await store?.close().catch(() => {});
    await rm(directory, { recursive: true, force: true }); throw error;
  }
}

test("remote MCP ability mentions use durable admission and the runtime queue before a single Provider submission", async t => {
  const f = await fixture({ bindRole: true, mentionMcp: true });
  t.after(f.close);
  const { store } = f;
  const { session, logical } = await store.getSessionReferenceData("logical");
  const reference = { ...f.reference, metadata: { session, logicalRoute: logical } };
  const sent = [], changed = [];
  const queue = createRuntimeAgentWorkQueue({ store, scheduleAgentWorkDrain() {},
    providerDispatchDecision: () => ({ allowed: true, supportsNoTools: true }),
    sendUnifiedSessionMessage: (...args) => operation.sendUnifiedSessionMessage(...args) });
  const operation = createSessionMessageOperation({
    store, requireSessionReference: () => reference,
    sessionAbilityPreferences: new AsyncSessionAbilityPreferences({ store }),
    sessionBindingReadinessProbe: { activeReference: () => reference, verify: () => ({ ready: true }) },
    sessionApplicationService: { sendMessage(id, message) {
      sent.push([id, message.mentions]);
      return { turnId: "test-turn", delivery: "accepted" };
    } },
    agentProviderRegistry: { supports: () => true },
    collaborationCore: { getAgentForSession: () => ({ agentId: session.agentId }) },
    admitActiveUserMessage: () => assert.fail("a mention cannot bypass the durable admission"),
    scheduleAgentWorkDrain() {}, registerRuntimeQueuedWork: queue.registerRuntimeQueuedWork,
    publishProviderEventOutbox() {}, decorateSessionForClient: () => ({ readiness: "ready" }),
    providerTurnResponseWatchdog: { watch() {} }, now: () => new Date().toISOString(),
    emitEvent(name, data) { if (name === "SessionAbilitiesChanged") changed.push(data.sessionId); }
  });
  const input = reliableInput(f, "status");
  input.content.mentions = [{ targetType: "mcp", targetId: "mcp:one", displayName: "Computer Use" }];
  const receipt = await operation.admitReliableMessage(session.id, input.content, input.source);
  assert.equal(receipt.accepted, true);
  assert.deepEqual(changed, ["logical"]);
  await queue.drainAgentWork(session.id);
  assert.deepEqual(sent, [[session.id, input.content.mentions]]);
  const delivery = await store.getMessageDelivery(input.deliveryId);
  assert.equal(delivery.attemptCount, 1);
  assert.equal(delivery.providerTurnId, "test-turn");
  const replay = await operation.admitReliableMessage(session.id, input.content, input.source);
  assert.equal(replay.task.operationId, receipt.task.operationId);
  assert.deepEqual(changed, ["logical"]);
  assert.equal(sent.length, 1);
});

test("ability mentions commit with a reliable message and never re-enable on replay", async t => {
  const f = await fixture({ mentionSkill: true });
  t.after(f.close);
  const preferences = new AsyncSessionAbilityPreferences({ store: f.store });
  const input = reliableInput(f, "activate");
  const skill = { targetType: "skill", targetId: "skill:one", displayName: "One" };
  input.content.mentions = [skill];
  const admitted = await f.store.admitUserMessage(input);
  assert.equal(admitted.abilityReceipt.preferences.resourceVersion, 1);
  assert.deepEqual(admitted.task.source.messageContent.mentions, [skill]);
  assert.equal(await preferences.isDisabled("logical", "skill", "skill:one"), false);
  await preferences.update("logical", { kind: "skill", id: "skill:one", disabled: true,
    requestId: "manual-off", expectedResourceVersion: 1 });
  const duplicate = await f.store.admitUserMessage(input);
  assert.equal(duplicate.inserted, false);
  assert.equal(duplicate.abilityReceipt, undefined);
  assert.equal(await preferences.isDisabled("logical", "skill", "skill:one"), true);

  const denied = f.input("denied");
  denied.source.automationId = "automation";
  denied.content.mentions = [skill];
  await assert.rejects(f.store.admitUserMessage(denied), { code: "CAPABILITY_ACTIVATION_FORBIDDEN" });
  const invalid = f.input("invalid");
  invalid.content.mentions = [skill, { targetType: "mcp", targetId: "mcp:missing", displayName: "Missing" }];
  await assert.rejects(f.store.admitUserMessage(invalid), { code: "CAPABILITY_NOT_AVAILABLE" });
  assert.equal(await f.store.getMessageDelivery(denied.deliveryId), null);
  assert.equal(await f.store.getMessageDelivery(invalid.deliveryId), null);
  assert.equal((await preferences.preferences("logical")).resourceVersion, 2);
  assert.equal(await preferences.isDisabled("logical", "skill", "skill:one"), true);
});

test("reliable admission returns running status and queue position from the same write", async () => {
  const f = await fixture({ claimedMessage: "active" });
  try {
    for (const position of [1, 2]) {
      const input = f.input(String(position));
      input.source.clientReceipt = { deviceId: "phone", requestId: String(position), payloadHash: "fixture",
        acceptedAt: "2026-12-02T00:00:00Z", expiresAt: "2026-12-09T00:00:00Z" };
      const admitted = await f.store.admitUserMessage(input);
      assert.equal(admitted.queuePosition, position);
      assert.equal(admitted.hasRunningTask, true);
    }
  } finally { await f.close(); }
});

test("ending an unconfirmed wait frees the running slot and never assigns an unidentified late turn to the next message", async () => {
  const f = await fixture({ claimedMessage: "old", missingReceipt: true });
  try {
    const command = { sessionId: "session", operationId: "message:old" };
    assert.equal(await f.store.endMessageReceiptWait({ ...command, sessionId: "other" }), null);
    const ended = await f.store.endMessageReceiptWait(command);
    assert.equal(ended.source.dispatchBlock.code, "RECEIPT_WAIT_ENDED");
    assert.equal((await f.store.endMessageReceiptWait(command)).status, "failed");
    assert.equal(await f.store.getRunningAgentTaskForSession("session"), null);
    assert.equal((await f.store.getSessionItem("session", "message:old")).userMessageStatus, "failed");
    assert.equal((await f.store.getMessageDelivery("delivery:old")).attemptCount, 1);

    const local = new CorptieStore(f.paths);
    try {
      await local.initialize({ resolveDataPath: false, initializeRuntimeIndexes: false });
      const next = f.input("next");
      local.createUserMessageDelivery(next);
      local.claimAgentTask(next.messageId);
      local.updateMessageDelivery(next.deliveryId, { status: "dispatching", attemptCount: 1 });
      const binding = { ...f.reference, sessionId: "session" };
      const projector = new ProviderEventProjector({ store: local });
      local.runInTransaction(() => projector.project({ binding, event: { ...binding, type: "turn.completed",
        turnId: "late", receivedAt: new Date().toISOString(), payload: {} } }));
      assert.equal(local.getAgentTask(next.messageId).targetTurnId, null);
      assert.equal(local.getMessageDelivery(next.deliveryId).providerTurnId, null);
      await f.store.recordMessageDispatchReceipt({ sessionId: "session", deliveryId: "delivery:old",
        reference: binding, result: { delivery: "accepted", turnId: "late" }, timestamp: new Date().toISOString() });
      assert.equal(local.getMessageDelivery("delivery:old").status, "completed");
      assert.equal(local.getAgentTask("message:old").status, "completed");
      assert.equal(local.getAgentTask(next.messageId).status, "running");
    } finally { await local.close(); }
  } finally { await f.close(); }
});

test("a waiting operation recovers a persisted exact receipt and terminal turn without another send", async () => {
  const f = await fixture({ claimedMessage: "old", missingReceipt: true });
  try {
    const local = new CorptieStore(f.paths);
    try {
      await local.initialize({ resolveDataPath: false, initializeRuntimeIndexes: false });
      local.updateMessageDelivery("delivery:old", { status: "processing", providerTurnId: "exact",
        providerAcknowledgedAt: new Date().toISOString() }, { receiptReconciliation: true });
      local.upsertSessionTurn({ sessionId: "session", bindingId: "binding", routingVersion: 1,
        turnId: "exact", executionStatus: "completed" });
      const snapshot = await f.store.readRuntimeQueueSnapshot("session");
      assert.equal(snapshot.receiptTurnId, "exact");
      const recovered = await f.store.recoverRuntimeQueueOperation(snapshot.running, snapshot.runIdentity);
      assert.equal(recovered.targetTurnId, "exact");
      assert.equal(recovered.status, "completed");
      assert.equal(local.getMessageDelivery("delivery:old").attemptCount, 1);
    } finally { await local.close(); }
  } finally { await f.close(); }
});

function reliableInput(f, requestId = "request-one", images = []) {
  const messageId = `client:${createHash("sha256").update(`device:${requestId}`).digest("hex")}`;
  return { ...f.input(requestId), messageId, deliveryId: `delivery:${messageId}`,
    content: { text: requestId, images }, source: { type: "remote-client", messageId,
      clientReceipt: { deviceId: "device", requestId, payloadHash: `fingerprint:${requestId}`,
        acceptedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400000).toISOString() } } };
}

const claim = (f, input, reference = f.reference) => f.store.beginMessageDispatch({ sessionId: input.sessionId,
  deliveryId: input.deliveryId, reference, startedAt: new Date().toISOString() });

function dispatchEvent({reference}, type, turnId = "turn:A") {
  const {providerId, providerSessionId, bindingId, logicalSessionId, routingVersion} = reference;
  const at = new Date().toISOString();
  return {schemaVersion: 1, providerId, providerSessionId, bindingId, logicalSessionId, routingVersion,
    providerEventId: type + ":" + turnId, providerSequence: null, turnId, type, occurredAt: at, receivedAt: at,
    payload: type === "turn.failed" ? {error: {code: "PROVIDER_ERROR", message: "Provider failed"}} : {}};
}

async function holdDispatch(f, input, task) {
  return f.store.settleRuntimeQueueDispatch(task, {state: "unknown", code: "PROVIDER_DISPATCH_TIMEOUT",
    deliveryId: input.deliveryId, bindingId: f.reference.bindingId, routingVersion: f.reference.routingVersion,
    providerTurnId: "turn:A", message: "Waiting for receipt"});
}

test("approval compares the actual request across the Store worker and dispatches exactly once", async t => {
  const f = await fixture();
  t.after(f.close);
  const { store } = f;
  const host = { deviceId: "desktop", sshWorkspace: true, serverId: "target" };
  const item = { id: "choice:cat", type: "choice", text: "Read the handoff?", status: "pending",
    bindingId: "binding", turnId: "turn:approval",
    options: [{ id: "yes", label: "Yes", role: "approve" }, { id: "no", label: "No", role: "deny" }] };
  await store.upsertTimelineItemProjection("session", item);
  const expected = await store.getSessionItem("session", item.id);
  for (const changed of [{ text: "Different request" }, { bindingId: "different" }, { options: item.options.slice(1) }]) {
    await store.upsertTimelineItemProjection("session", { ...item, ...changed });
    assert.equal(await store.transitionClientInteraction("session", expected, { ...expected, status: "dispatching" }), false);
  }
  await store.upsertTimelineItemProjection("session", item);
  const calls = [];
  const api = new ClientSessionAPI({ store, messageStore: store, imageUploads: {},
    readSession: (id, options) => store.getSessionReferenceData(id, options),
    respondToApproval: async (id, input) => {
      assert.equal((await store.getSessionItem(id, input.itemId)).status, "dispatching");
      calls.push([id, input.optionId, input.approved]);
    } });
  const input = { itemId: item.id, optionId: "yes" };
  for (let i = 0; i < 2; i++) assert.equal((await api.approval(host, "logical", input, () => host)).status, "submitted");
  assert.equal((await store.getSessionItem("session", item.id)).status, "submitted");
  assert.deepEqual(calls, [["session", "yes", true]]);
});

test("permission edits apply in commit order and publish the last pair in inventory", async t => {
  const f = await fixture();
  t.after(f.close);
  const { store, reference } = f;
  await store.admitUserMessage(f.input("first"));
  const { updateCodexProviderPermissions } = createCodexSessionCommands({ store });
  const change = (value, route = reference) => updateCodexProviderPermissions(route, value, {
    commitPermissions: permissions => store.persistSessionPermissions({ reference: route, permissions })
  });
  const read = { sandbox: "read-only", approvalPolicy: "on-request" };
  const full = { sandbox: "danger-full-access", approvalPolicy: "never" };
  const inventory = new ClientReadAPI(store);
  const before = await inventory.realtimeSnapshot();
  const [first, last] = await Promise.all([change(read), change(full)]);
  assert.equal(first.external.sandbox, read.sandbox);
  assert.equal(last.external.sandbox, full.sandbox);
  await assert.rejects(store.persistSessionPermissions({ reference, permissions:read,
    expectedPermissionRevision:sessionPermissionRevision(first) }), { code:"SESSION_PERMISSIONS_CHANGED" });
  const snapshot = await inventory.realtimeSnapshot();
  assert.ok(snapshot.revision > before.revision);
  const session = snapshot.sessions.find(item => item.id === reference.sessionId);
  assert.equal(session.title, "Messages");
  assert.deepEqual({ sandbox: session.sandbox, approvalPolicy: session.approvalPolicy }, full);
  await assert.rejects(change(full, { ...reference, routingVersion: reference.routingVersion + 1 }),
    { code: "SESSION_BINDING_CHANGED" });
  const updated = await change({ sandbox: "workspace-write", approvalPolicy: "ask-risky" });
  assert.equal(updated.external.approvalPolicy, "ask-risky");
  assert.equal(updated.external.provider, "provider:test");
});

test("workspace capabilities opt into a role label without enlarging normal message reads", async t => {
  const f = await fixture({ bindRole: true });
  t.after(f.close);
  const projected = await f.store.getSessionReferenceData("logical", { includeRoleName: true });
  assert.equal(projected.roleName, "Agent");
  const normal = await f.store.getSessionReferenceData("logical");
  assert.equal(Object.hasOwn(normal, "roleName"), false);
  assert.equal(Object.hasOwn(normal, "modeWorkerSessionId"), false);
});

test("a live timeout confirms admission once and a rolled-back late start recovers the same message", async t => {
  const writerGate = new Int32Array(new SharedArrayBuffer(4));
  writerGate[0] = 2;
  const f = await fixture({bindRole: true, writerGate});
  t.after(f.close);
  const {store} = f;
  const {session, logical} = await store.getSessionReferenceData("logical");
  const reference = {...f.reference, metadata: {session, logicalRoute: logical}};
  const input = {...f.input("A"), createdAt: new Date().toISOString()};
  Object.assign(input.source, {deliveryId: input.deliveryId, messageId: input.messageId,
    syncCommandId: "command:A", syncClientMessageId: "client:A"});
  let calls = 0, publications = 0;
  const operation = createSessionMessageOperation({store, requireSessionReference: () => reference,
    emitEvent() {}, now: () => new Date().toISOString(), providerDispatchTimeoutMs: 10,
    sessionApplicationService: { async sendMessage(_sessionId, _message, context) {
      calls++;
      try { await context.waitForProviderAcknowledgement(new Promise(() => {})); }
      catch (error) { throw Object.assign(error, {providerTurnId: "turn:A"}); }
    } }});
  const queue = createRuntimeAgentWorkQueue({store, scheduleAgentWorkDrain() {},
    sendUnifiedSessionMessage: operation.sendUnifiedSessionMessage});
  const receipt = await queue.admitActiveUserMessage(input, reference, () => {}, false, null, {busy: false});
  assert.equal(receipt.memoryAccepted, true);
  await queue.flushLiveWrites();
  const delivery = () => store.getMessageDelivery(input.deliveryId);
  const task = () => store.getAgentTask(input.messageId);
  const item = async () => (await store.readSessionSync("logical", null, true)).page.items.find(i => i.id === input.messageId);
  const pending = await delivery();
  assert.equal(pending.status, "dispatching");
  assert.equal(pending.providerAcknowledgedAt, null);
  assert.equal(pending.providerTurnId, null);
  assert.equal(pending.pendingProviderTurnId, "turn:A");
  assert.equal((await task()).status, "running");
  assert.equal((await item()).userMessageStatus, "preparing");
  assert.equal((await item()).executionBlock.code, "PROVIDER_RECEIPT_PENDING");
  assert.equal((await item()).receiptWaitOperationId, input.messageId);
  const db = new DatabaseSync(f.paths.dbPath, {readOnly: true});
  try { assert.equal(db.prepare("SELECT count(*) AS n FROM session_turns").get().n, 0); }
  finally { db.close(); }
  await assert.rejects(store.recordMessageDispatchReceipt({sessionId: "session", deliveryId: input.deliveryId,
    reference: f.reference, result: {delivery: "accepted", turnId: "other"}, timestamp: new Date().toISOString()}),
    {code: "PROVIDER_SEND_RECEIPT_CORRELATION_CONFLICT"});
  await store.ingestProviderEvent(dispatchEvent(f, "turn.completed", "other"));
  assert.equal((await task()).targetTurnId, null);
  assert.equal((await delivery()).providerTurnId, null);
  const service = new AsyncProviderEventIngestionService({store, onCommitted() { publications++; }});
  Atomics.store(writerGate, 0, 5);
  const started = dispatchEvent(f, "turn.started");
  assert.equal((await service.ingest(started)).status, "applied");
  assert.equal(Atomics.load(writerGate, 0), 6);
  assert.equal((await service.ingest(started)).status, "duplicate");
  assert.equal(publications, 1);
  assert.equal((await delivery()).providerTurnId, "turn:A");
  assert.ok((await delivery()).providerAcknowledgedAt);
  assert.equal((await delivery()).pendingProviderTurnId, undefined);
  assert.equal((await task()).lastError, null);
  assert.equal((await task()).executionEvidence.restartRecovery.state, "resolved");
  assert.ok(!(await item()).executionBlock);
  assert.equal((await service.ingest(dispatchEvent(f, "turn.completed"))).status, "applied");
  assert.equal((await task()).status, "completed");
  assert.equal((await delivery()).status, "completed");
  assert.equal((await item()).userMessageStatus, "consumed");
  assert.equal((await item()).commandId, "command:A");
  assert.equal((await item()).clientMessageId, "client:A");
  assert.equal((await delivery()).attemptCount, 1);
  assert.equal(calls, 1);
});

for (const status of ["completed", "failed", "cancelled"]) {
  test("a late terminal without a start event settles the original dispatch as " + status, async t => {
    const f = await fixture({bindRole: true});
    t.after(f.close);
    const input = {...reliableInput(f), createdAt: new Date().toISOString()};
    const {task} = await f.store.admitUserMessage(input, {claimIdle: true});
    await holdDispatch(f, input, task);
    let store = f.store;
    if (status === "completed") {
      await store.close();
      await recoverStartupExecutionOffMainThread(f.paths);
      store = new AsyncCorptieStore(f.paths);
      await store.initialize();
      t.after(() => store.close());
      assert.equal((await store.getMessageDelivery(input.deliveryId)).status, "dispatching");
      assert.equal((await store.admitUserMessage(input, {claimIdle: true})).inserted, false);
    }
    const event = dispatchEvent(f, "turn." + status);
    assert.equal((await store.ingestProviderEvent(event)).status, "applied");
    assert.equal((await store.ingestProviderEvent(event)).status, "duplicate");
    const delivery = await store.getMessageDelivery(input.deliveryId), settled = await store.getAgentTask(input.messageId);
    assert.equal(delivery.status, status);
    assert.equal(settled.status, status);
    assert.equal(settled.targetTurnId, "turn:A");
    assert.equal(delivery.attemptCount, 1);
    assert.ok(!settled.source.dispatchBlock);
    if (status === "failed") assert.match(settled.lastError, /Provider failed/);
  });
}

test("ending a timed-out wait keeps its Turn correlation isolated from the successor", async t => {
  const f = await fixture({bindRole: true});
  t.after(f.close);
  const input = {...reliableInput(f), createdAt: new Date().toISOString()};
  const {task} = await f.store.admitUserMessage(input, {claimIdle: true});
  await holdDispatch(f, input, task);
  const ended = await f.store.endMessageReceiptWait({sessionId: "session", operationId: task.operationId});
  assert.equal(ended.status, "failed");
  const next = {...reliableInput(f, "next"), createdAt: new Date().toISOString()};
  assert.equal((await f.store.admitUserMessage(next, {claimIdle: true})).task.status, "running");
  await f.store.ingestProviderEvent(dispatchEvent(f, "turn.completed"));
  assert.equal((await f.store.getMessageDelivery(input.deliveryId)).status, "completed");
  assert.equal((await f.store.getAgentTask(input.messageId)).status, "completed");
  assert.ok(!(await f.store.getSessionItem("session", input.messageId)).executionBlock);
  assert.equal((await f.store.getMessageDelivery(next.deliveryId)).providerTurnId, null);
  assert.equal((await f.store.getAgentTask(next.messageId)).status, "running");
});

test("a legacy timeout requires an exact receipt and matching durable Turn before removing its synthetic failure", async t => {
  const f = await fixture({bindRole: true});
  t.after(f.close);
  const input = {...reliableInput(f), createdAt: new Date().toISOString()};
  await f.store.admitUserMessage(input, {claimIdle: true});
  const local = new CorptieStore(f.paths);
  const placeholder = "delivery:" + input.deliveryId;
  const failure = {code: "PROVIDER_DISPATCH_TIMEOUT", message: "timed out"};
  const lastError = failure.code + ": " + failure.message;
  const reference = f.reference;
  const receipt = {sessionId: "session", deliveryId: input.deliveryId, reference,
    result: {delivery: "accepted", turnId: "turn:A"}, timestamp: new Date().toISOString()};
  try {
    await local.initialize({resolveDataPath: false, initializeRuntimeIndexes: false});
    local.runInTransaction(() => {
      local.updateMessageDelivery(input.deliveryId, {status: "failed", lastError});
      local.updateAgentTask(input.messageId, {status: "failed", lastError});
      local.upsertSessionTurn({...reference, turnId: placeholder, executionStatus: "failed", failure});
      local.db.run("UPDATE session_items SET raw_metadata_json=? WHERE id=?", [JSON.stringify({dispatchFailure: failure}), input.messageId]);
    });
    const conflict = {code: "PROVIDER_SEND_RECEIPT_CORRELATION_CONFLICT"};
    await assert.rejects(f.store.recordMessageDispatchReceipt(receipt), conflict);
    await f.store.ingestProviderEvent(dispatchEvent(f, "turn.completed"));
    assert.equal(local.getMessageDelivery(input.deliveryId).status, "failed", "no matching by time");
    await assert.rejects(f.store.recordMessageDispatchReceipt({...receipt,
      reference: {...reference, routingVersion: reference.routingVersion + 1}}), conflict);
    assert.ok(local.getSessionTurn("session", reference.bindingId, placeholder));
    await f.store.recordMessageDispatchReceipt(receipt);
    await f.store.recordMessageDispatchReceipt(receipt);
    assert.equal(local.getMessageDelivery(input.deliveryId).status, "completed");
    assert.equal(local.getAgentTask(input.messageId).status, "completed");
    assert.equal(local.getSessionTurn("session", reference.bindingId, placeholder), null);
    const item = local.getSessionItem("session", input.messageId);
    assert.equal(item.turnId, "turn:A");
    assert.equal(item.userMessageStatus, "consumed");
    assert.ok(!JSON.parse(item.rawMetadataJSON).dispatchFailure);
  } finally { await local.close(); }
});

test("an explicitly unsent timeout fails the claim without creating a receipt wait", async t => {
  const f = await fixture({bindRole: true});
  t.after(f.close);
  const {session, logical} = await f.store.getSessionReferenceData("logical");
  const reference = {...f.reference, metadata: {session, logicalRoute: logical}};
  const input = {...f.input("A"), createdAt: new Date().toISOString()};
  Object.assign(input.source, {deliveryId: input.deliveryId, messageId: input.messageId});
  const operation = createSessionMessageOperation({store: f.store, requireSessionReference: () => reference,
    emitEvent() {}, now: () => new Date().toISOString(), sessionApplicationService: {async sendMessage() {
      throw Object.assign(new Error("unsent timeout"), {code: "PROVIDER_DISPATCH_TIMEOUT", dispatchState: "not_sent"});
    }}});
  const queue = createRuntimeAgentWorkQueue({store: f.store, logError() {}, scheduleAgentWorkDrain() {},
    sendUnifiedSessionMessage: operation.sendUnifiedSessionMessage});
  const statuses = [];
  const accepted = await queue.admitActiveUserMessage(input, reference, () => {}, false, null, {busy: false},
    (_at, error) => { statuses.push(error?.code ?? "dispatching"); return {id:input.messageId}; });
  assert.equal(accepted.memoryAccepted, true);
  await queue.flushLiveWrites();
  assert.deepEqual(statuses, ["dispatching","PROVIDER_DISPATCH_TIMEOUT"]);
  assert.equal((await f.store.getMessageDelivery(input.deliveryId)).status, "failed");
  assert.equal((await f.store.getAgentTask(input.messageId)).status, "failed");
});

test("a timeout cannot supersede a Provider event which committed first", async t => {
  const f = await fixture({bindRole: true});
  t.after(f.close);
  const input = {...reliableInput(f), createdAt: new Date().toISOString()};
  const {task} = await f.store.admitUserMessage(input, {claimIdle: true});
  await f.store.ingestProviderEvent(dispatchEvent(f, "turn.started"));
  await holdDispatch(f, input, task);
  assert.equal((await f.store.getMessageDelivery(input.deliveryId)).providerTurnId, "turn:A");
  assert.equal((await f.store.getAgentTask(task.operationId)).targetTurnId, "turn:A");
  assert.ok(!(await f.store.getAgentTask(task.operationId)).source.dispatchBlock);
});

for (const failedSuccessor of [false, true]) test(
  `live queue recovers after admission rollback (next admission also failed: ${failedSuccessor})`, async t => {
    const f = await fixture({ bindRole: true });
    t.after(f.close);
    const { store } = f;
    const { session } = await store.getSessionReferenceData("logical");
    const reference = { ...f.reference, metadata: { session } };
    // Model a final refusal after local retries. A transient rollback now stays in the persistence queue.
    const unavailable = () => Object.assign(new Error("Worker unavailable"), {
      code: "STORE_WORKER_UNAVAILABLE", outcome: "not_submitted", retryable: false
    });
    const command = store.command.bind(store);
    store.command = async (method, args, options) => {
      if (method === "admitUserMessage") {
        if (args[0].text === "first") throw Object.assign(new Error("Rolled back"), { code: "STORE_WRITE_NOT_COMMITTED", retryable: false });
        if (args[0].text === "interrupted") throw unavailable();
      }
      return command(method, args, options);
    };
    const calls = [];
    const queue = createRuntimeAgentWorkQueue({ store, scheduleAgentWorkDrain() {},
      async sendUnifiedSessionMessage(sessionId, text, source, { activeAdmission }) {
        calls.push(text);
        if (text === "interrupted") throw unavailable();
        const result = { delivery: "accepted", turnId: text };
        activeAdmission.submitted.resolve(result);
        await activeAdmission.projection;
        await store.recordMessageDispatchReceipt({ sessionId, deliveryId: "delivery:" + text,
          reference, result, timestamp: new Date().toISOString() });
        return { result };
      }
    });
    const send = name => queue.admitActiveUserMessage({ ...f.input(name), createdAt: new Date().toISOString() },
      reference, () => {}, false, null, { busy: false });
    const end = turnId => queue.receiveLiveProviderEvent(reference.providerId, reference.providerSessionId,
      () => ({ ...reference, type: "turn.completed", turnId }));

    await assert.rejects((await send("first")).projection, { code: "STORE_WRITE_NOT_COMMITTED" });
    if (failedSuccessor) {
      await assert.rejects((await send("interrupted")).projection, { code: "STORE_WORKER_UNAVAILABLE" });
      end("first");
      await queue.flushLiveWrites();
    }
    const next = await send("next");
    await next.projection;
    assert.equal((await store.readMessageQueue(session.id)).count, 1);
    if (!failedSuccessor) end("first");
    await queue.tickAgentWorkQueue({ forceDiscovery: false });
    await queue.flushLiveWrites();
    assert.equal((await store.readMessageQueue(session.id)).count, 0);
    assert.equal((await store.getMessageDelivery("delivery:next")).attemptCount, 1);
    assert.equal((await store.getAgentTask("message:next")).targetTurnId, "next");
    end("first");
    end("next");
    await queue.flushLiveWrites();
    await queue.tickAgentWorkQueue({ forceDiscovery: false });
    assert.equal((await store.getAgentTask("message:next")).status, "completed");
    assert.deepEqual(calls, failedSuccessor ? ["first", "interrupted", "next"] : ["first", "next"]);
  });

test("live A, pause B/C, cancel B and admit D: only C and D start once after resume", async t => {
  const f = await fixture({bindRole:true, pairCount:1});
  t.after(f.close);
  const {store} = f, id = "session";
  const {session,logical} = await store.getSessionReferenceData("logical");
  const reference = {...f.reference,metadata:{session,logicalRoute:logical}};
  const starts = [], broadcasts = [];
  const queue = createRuntimeAgentWorkQueue({store, scheduleAgentWorkDrain() {},
    inspectCollaborationSession: async () => "idle",
    sendUnifiedSessionMessage: async (sessionId,text,source,{activeAdmission}) => {
      starts.push(text);
      const result = {turnId:text,delivery:"accepted"};
      activeAdmission?.submitted.resolve(result);
      await activeAdmission?.projection;
      await store.recordMessageDispatchReceipt({sessionId,deliveryId:"delivery:" + text,reference,
        result,timestamp:new Date().toISOString()});
      return {result};
    }});
  const send = async letter => {
    const input = {...f.input(letter),createdAt:new Date().toISOString()};
    const receipt = await queue.admitActiveUserMessage(input,reference,()=>{},false,()=>{},{busy:false},
      ()=>broadcasts.push(letter));
    await receipt.projection;
    if (!receipt.memoryAccepted) queue.registerRuntimeQueuedWork(id,receipt.task.operationId,false);
    return receipt;
  };
  const page = async () => (await store.readSessionSync("logical",null,true)).page;
  const visible = async () => (await page()).items.map(item=>item.text);
  await send("A");
  await queue.flushLiveWrites();
  const cursor = (await store.readSessionSync(id,null)).revision;
  await send("B");
  await send("C");
  assert.deepEqual(broadcasts,["A"]);
  assert.deepEqual(await visible(),["A"]);
  assert.equal((await page()).messageQueue.count,2);
  assert.deepEqual((await store.readMessageQueue(id)).items.map(item=>item.text),["B","C"]);
  assert.ok((await store.readSessionSync(id,cursor)).changes.flatMap(c=>c.ops).every(op=>op.op==="queue.update"));
  const pause = queue.setMessageQueuePaused(id,true,0);
  // Terminal races the pause before its write acknowledgement.
  assert.equal(queue.receiveLiveProviderEvent(reference.providerId,reference.providerSessionId,
    ()=>({...reference,type:"turn.completed",turnId:"A"})),true);
  assert.equal((await pause).paused,true);
  await queue.flushLiveWrites();
  assert.equal((await store.readMessageQueue("session-0")).paused,false);
  assert.equal((await store.getAgentTask("message:A")).status,"completed");
  const cancel = () => queue.withLiveQueueRemoval(id,"message:B",
    ()=>store.cancelQueuedUserMessage({sessionId:id,operationId:"message:B"}));
  assert.equal((await Promise.all([cancel(),cancel()])).filter(Boolean).length,1);
  queue.forgetRuntimeQueuedWork(id,"message:B");
  assert.equal((await send("D")).task.status,"queued");
  await queue.tickAgentWorkQueue({forceDiscovery:false});
  assert.deepEqual(starts,["A"]);
  assert.deepEqual(await visible(),["A"]);
  assert.deepEqual((await store.readMessageQueue(id)).items.map(item=>item.text),["C","D"]);
  assert.equal((await store.readOrdinaryMessageScope(id,false)),false);
  assert.equal((await queue.setMessageQueuePaused(id,false,0)).paused,true);
  assert.equal((await queue.setMessageQueuePaused(id,false,1)).generation,2);
  for (const name of ["C","D"]) {
    await queue.drainAgentWork(id);
    assert.equal(starts.at(-1),name);
    assert.equal(await store.cancelQueuedUserMessage({sessionId:id,operationId:"message:"+name}),null);
    await store.projectLiveMessageEnd(id,"message:"+name,reference.bindingId,name,"completed");
  }
  await queue.tickAgentWorkQueue({forceDiscovery:false});
  assert.deepEqual(starts,["A","C","D"]);
  assert.deepEqual(await visible(),starts);
  assert.equal((await store.readMessageQueue(id)).count,0);
  assert.equal((await store.getMessageDelivery("delivery:B")).status,"cancelled");
  assert.equal((await store.getSessionItem(id,"message:B")).id,"message:B");
});

test("live cancellation holds the head across a concurrent terminal and rejects duplicate cancellation", async t => {
  const f = await fixture({bindRole:true});
  t.after(f.close);
  const {session} = await f.store.getSessionReferenceData("logical");
  const ref = {...f.reference,metadata:{session}}, starts=[];
  const queue = createRuntimeAgentWorkQueue({store:f.store, scheduleAgentWorkDrain() {},
    sendUnifiedSessionMessage: async (sessionId,text,_,{activeAdmission})=>{
      starts.push(text);
      const result={turnId:text,delivery:"accepted"};
      activeAdmission.submitted.resolve(result);
      await activeAdmission.projection;
      await f.store.recordMessageDispatchReceipt({sessionId,deliveryId:"delivery:"+text,reference:ref,result,timestamp:new Date().toISOString()});
      return {result};
    }});
  for (const name of ["A","B","C"]) {
    await queue.admitActiveUserMessage({...f.input(name),createdAt:new Date().toISOString()},ref,()=>{},false,()=>{},{busy:false});
  }
  await queue.flushLiveWrites();
  const permission = Promise.withResolvers();
  const removing = queue.withLiveQueueRemoval(session.id,"message:B",async()=>{
    await permission.promise;
    return f.store.cancelQueuedUserMessage({sessionId:session.id,operationId:"message:B"});
  });
  await assert.rejects(queue.withLiveQueueRemoval(session.id,"message:B",assert.fail),{code:"SESSION_BUSY"});
  queue.receiveLiveProviderEvent(ref.providerId,ref.providerSessionId,()=>({...ref,type:"turn.completed",turnId:"A"}));
  assert.deepEqual(starts,["A"]);
  permission.resolve();
  assert.equal((await removing).status,"cancelled");
  await queue.flushLiveWrites();
  assert.deepEqual(starts,["A","C"]);
  assert.deepEqual((await f.store.readSessionSync(session.id,null)).page.items.map(i=>i.text),starts);
});

async function stopScenario(t, {empty = false, race = false, timeout = false, cold = false} = {}) {
  const f = await fixture({bindRole:true,pairCount:1});
  t.after(f.close);
  let store = f.store;
  const {session,logical} = await store.getSessionReferenceData("logical");
  const reference = {...f.reference,routingVersion:logical.routingVersion,metadata:{session,logicalRoute:logical}};
  const starts = [], interrupts = [], scheduled = new Set();
  function runtime() {
    return createRuntimeAgentWorkQueue({store, inspectCollaborationSession:async()=>"idle",
      scheduleAgentWorkDrain: id => scheduled.add(id),
      async sendUnifiedSessionMessage(sessionId,text,source,{activeAdmission}) {
        starts.push(text);
        const result = {turnId:text,delivery:"accepted"};
        activeAdmission?.submitted.resolve(result);
        await activeAdmission?.projection;
        await store.recordMessageDispatchReceipt({sessionId,deliveryId:"delivery:"+text,reference,
          result,timestamp:new Date().toISOString()});
        return {result};
      }});
  }
  let queue = runtime();
  const send = async letter => {
    const receipt = await queue.admitActiveUserMessage({...f.input(letter),createdAt:new Date().toISOString()},
      reference,()=>{},false,()=>{},cold && letter !== "A" ? null : {busy:false});
    await receipt.projection;
    if (!receipt.memoryAccepted) queue.registerRuntimeQueuedWork(session.id,receipt.task.operationId,false);
    return receipt;
  };
  await send("A");
  await queue.flushLiveWrites();
  if (cold) {
    // Reconstruct the host with only the persisted receipt for A. A stale
    // observed target must fail even inside the serial writer.
    queue = runtime();
    await assert.rejects(queue.pauseForUserInterrupt({...reference,turnId:"previous"},false),
      {code:"SESSION_INTERRUPT_TARGET_CHANGED"});
    assert.equal((await store.readMessageQueue(session.id)).paused,false);
  }
  if (!empty) { await send("B"); await send("C"); }
  const alreadyPaused = cold && !race;
  if (alreadyPaused) await queue.setMessageQueuePaused(session.id,true,0);
  const terminal = () => queue.receiveLiveProviderEvent(reference.providerId,reference.providerSessionId,
    ()=>({...reference,type:"turn.cancelled",turnId:"A"}));
  async function storedTerminal(type) {
    const {providerId,providerSessionId,bindingId,logicalSessionId,routingVersion} = reference;
    const at = new Date().toISOString();
    const event = {schemaVersion:1,providerId,providerSessionId,bindingId,logicalSessionId,routingVersion,
      providerEventId:"terminal:A",providerSequence:null,turnId:"A",type,occurredAt:at,receivedAt:at,payload:{}};
    assert.equal((await store.ingestProviderEvent(event)).status,"applied");
    assert.equal((await store.ingestProviderEvent(event)).status,"duplicate");
  }
  const blocked = Promise.withResolvers(), entered = Promise.withResolvers();
  const current = async () => store.readMessageQueue(session.id);
  const drainConcurrently = () => Promise.all(Array.from({length:8}, () => queue.drainAgentWork(session.id)));
  const makeConnection = async (deviceId = cold ? "desktop" : "phone") => {
    const commands = createSessionInteractionCommands({store,holdLiveInterrupt:queue.holdLiveInterrupt,
      pauseForUserInterrupt:queue.pauseForUserInterrupt,emitEvent(){},interruptTimeoutMs:timeout ? 25 : 15000,
      sessionApplicationService:{interrupt: async (id,{expectedExecution})=>{
        interrupts.push(expectedExecution.turnId);
        assert.equal((await current()).paused,true, "pause committed before native interrupt");
        if (timeout) return new Promise(()=>{});
        if (cold) await storedTerminal("turn.cancelled");
        else assert.equal(terminal(),true);
        await queue.flushLiveWrites();
        await drainConcurrently();
        return session;
      }}});
    const api = new ClientSessionAPI({store,messageStore:store,stop:commands.interruptUnifiedSession,
      holdLiveInterrupt:queue.holdLiveInterrupt,setMessageQueuePaused:queue.setMessageQueuePaused,
      cancelQueuedMessage:(id,operationId)=>queue.withLiveQueueRemoval(id,operationId,async()=>{
        const cancelled = await store.cancelQueuedUserMessage({sessionId:id,operationId});
        if (!cancelled) throw Object.assign(new Error("already removed"),{code:"SESSION_BUSY"});
        queue.forgetRuntimeQueuedWork(id,operationId);
      }),
      readSession: id=>store.getSessionReferenceData(id), actions:async()=>{
        if (!race) return {interrupt:{available:true}};
        entered.resolve();
        await blocked.promise;
        return {interrupt:{available:false,reason:"NO_ACTIVE_TURN"}};
      }});
    const socket = Object.assign(new EventEmitter(),{readyState:WebSocket.OPEN,bufferedAmount:0});
    socket.send = value => socket.emit("frame",JSON.parse(value));
    const identity = {deviceId};
    new SessionSyncSocketServer({sessionAPI:api,resourceWritesAllowed:true}).attach(socket,identity,()=>identity);
    const request = async frame => {
      const result = once(socket,"frame");
      socket.emit("message", JSON.stringify(frame),false);
      return (await result)[0];
    };
    assert.equal((await request({type:"hello","version":1,"interactionVersion":1})).type,"ready");
    return {close:()=>socket.emit("close"),
      page:()=>api.messageQueue(identity,"logical"),
      cancel:(id,operationId)=>api.cancelQueuedMessage(identity,id,{operationId}),
      resume:(generation,revalidate)=>api.setMessageQueuePaused(identity,"logical",{paused:false,generation},revalidate),
      stop:()=>request({type:"command",commandId:"stop-A",
      sessionId:"logical",operation:"interrupt",params:{turnId:"A",bindingId:reference.bindingId}})};
  };
  const first = await makeConnection();
  const stopping = first.stop();
  if (race) {
    await entered.promise;
    if (cold) await storedTerminal("turn.completed");
    else assert.equal(terminal(), true);
    await queue.flushLiveWrites();
    await drainConcurrently();
    assert.equal((await current()).paused,false, "no queue write before the device is revalidated");
    assert.deepEqual(starts,["A"]);
    blocked.resolve();
  }
  const receipt = await stopping;
  first.close();
  assert.equal(receipt.status,timeout ? "rejected" : "accepted",JSON.stringify(receipt));
  assert.equal(receipt.messageQueue?.paused,true,JSON.stringify(receipt));
  assert.equal(receipt.messageQueue.count,empty ? 0 : 2);
  assert.deepEqual(interrupts,race ? [] : ["A"]);
  assert.equal(receipt.messageQueue.generation,alreadyPaused ? 2 : 1);
  assert.ok(scheduled.has(session.id));
  if (timeout) {
    assert.equal(receipt.error.code,"SESSION_INTERRUPT_TIMEOUT");
    assert.equal(terminal(),true);
  }
  if (race) assert.equal(receipt.alreadyEnded,true);
  await queue.flushLiveWrites();
  await queue.tickAgentWorkQueue({forceDiscovery:false});
  assert.deepEqual(starts,["A"]);
  assert.equal((await store.readMessageQueue("session-0")).paused,false);
  assert.equal((await store.readSessionSync("logical",null,true)).page.messageQueue.paused,true);
  if (empty) {
    assert.equal((await send("D")).task.status,"queued");
    assert.deepEqual((await current()).items.map(i=>i.text),["D"]);
    assert.deepEqual(starts,["A"]);
    return;
  }
  assert.deepEqual((await current()).items.map(i=>i.text),["B","C"]);
  assert.equal((await store.getAgentTask("message:B")).source.liveDispatchReserved,undefined);
  await store.close();
  store = new AsyncCorptieStore({...f.paths,readConcurrency:1});
  await store.initialize();
  try {
    queue = runtime();
    await reconcileStartupQueue(f.paths,queue.registerRuntimeQueuedWork);
    const next = await makeConnection();
    const tablet = await makeConnection("tablet");
    try {
      assert.deepEqual(await next.stop(),receipt);
      assert.equal(await store.readOrdinaryMessageScope(session.id,false),false);
      assert.equal((await store.readSessionSync("logical",null,true)).page.messageQueue.paused,true);
      await queue.tickAgentWorkQueue({forceDiscovery:false});
      assert.deepEqual(starts,["A"]);
      assert.deepEqual((await store.readSessionSync(session.id,null)).page.items.map(i=>i.text),["A"]);
      const queued = await tablet.page();
      assert.deepEqual(queued,await next.page());
      assert.deepEqual(queued.items.map(item=>item.text),["B","C"]);
      const cursor = (await store.readSessionSync(session.id,null)).revision;
      await assert.rejects(tablet.cancel("logical-0","message:B"),{code:"MESSAGE_NOT_QUEUED"});
      assert.equal((await tablet.cancel("logical","message:B")).status,"cancelled");
      await assert.rejects(next.cancel("logical","message:B"),{code:"MESSAGE_NOT_QUEUED"});
      assert.deepEqual((await next.page()).items.map(item=>item.text),["C"]);
      const delta = await store.readSessionSync(session.id,cursor);
      assert.ok(delta.changes.flatMap(row=>row.ops).every(op=>op.op==="queue.update"));
      const generation = receipt.messageQueue.generation;
      await assert.rejects(next.resume(generation-1),{code:"MESSAGE_QUEUE_CHANGED"});
      await assert.rejects(tablet.resume(generation,()=>{ throw new Error("revoked"); }),/revoked/);
      await drainConcurrently();
      assert.deepEqual(starts,["A"]);
      assert.equal((await tablet.resume(generation)).paused,false);
      await drainConcurrently();
      assert.deepEqual(starts,["A","C"]);
      assert.deepEqual(await next.stop(),receipt);
      assert.equal((await current()).paused,false, "a lost receipt cannot re-pause C");
      assert.deepEqual(interrupts,race ? [] : ["A"]);
      await store.projectLiveMessageEnd(session.id,"message:C",reference.bindingId,"C","completed");
      await queue.tickAgentWorkQueue({forceDiscovery:false});
      assert.deepEqual(starts,["A","C"]);
      assert.deepEqual((await store.readSessionSync(session.id,null)).page.items.map(i=>i.text),starts);
    } finally { tablet.close(); next.close(); }
  } finally { await store.close(); }
}

test("user stop commits the queue before interrupt, restart and replay retain B/C until cancel B and resume C once",
  {timeout:30000}, t=>stopScenario(t));
test("a cold stop checks the persisted turn, supersedes a manual pause and rejects stale resume", {timeout:30000},
  t=>stopScenario(t,{cold:true}));
test("a terminal racing a stop receipt cannot run the next fast message", {timeout:30000},
  t=>stopScenario(t,{race:true}));
test("a stored turn completing during another device's stop validation cannot release ordinary B/C",
  {timeout:30000}, t=>stopScenario(t,{cold:true,race:true}));
test("stop timeout preserves the pause through late terminal, restart and duplicate stop", {timeout:30000},
  t=>stopScenario(t,{timeout:true}));
test("stopping without queued items still fences idle fast admission", {timeout:30000},
  t=>stopScenario(t,{empty:true}));

test("paused reliable retries, direct claims and provider holds do not block another Session", async t => {
  const f = await fixture({bindRole:true,pairCount:1});
  t.after(f.close);
  const {store}=f, id="session";
  const other=await store.getSessionReferenceData("logical-0");
  const reference={sessionId:other.sessionId,...other.logical.activeBinding};
  const starts=[];
  let enabled=false;
  const queue=createRuntimeAgentWorkQueue({store,scheduleAgentWorkDrain(){},
    providerDispatchDecision:task=>task.sessionId===id && !enabled
      ? {allowed:false,kind:"paused",code:"PROVIDER_DISABLED"} : {allowed:true},
    async sendUnifiedSessionMessage(sessionId,text,source){
      starts.push([sessionId,text]);
      const result={turnId:text,delivery:"accepted"};
      await store.recordMessageDispatchReceipt({sessionId,deliveryId:source.deliveryId,
        reference:sessionId===id ? f.reference : reference,result,timestamp:new Date().toISOString()});
      return {result};
    }});
  const pause=await queue.setMessageQueuePaused(id,true,0);
  const createdAt=Date.now();
  const b={...reliableInput(f,"B"),createdAt:new Date(createdAt-1).toISOString()};
  const c={...reliableInput(f,"C"),createdAt:new Date(createdAt).toISOString()};
  for (const input of [b,c,{...f.input("other"),sessionId:other.sessionId,binding:other.logical.activeBinding}]) {
    const {task}=await store.admitUserMessage(input);
    queue.registerRuntimeQueuedWork(task.sessionId,task.operationId);
  }
  const snapshot=await store.readRuntimeQueueSnapshot(id,[b.messageId,c.messageId]);
  assert.deepEqual(snapshot.queued.map(task=>task.text),["B","C"]);
  const [direct,idle,regular]=await Promise.all([claim(f,b),
    store.claimIdleUserDispatch(snapshot.queued[0],snapshot.runIdentity),
    store.claimRuntimeQueueOperation(snapshot.queued[1])]);
  assert.equal(direct.code,"MESSAGE_QUEUE_PAUSED");
  assert.equal(idle,null);
  assert.equal(regular,null);
  await Promise.all([queue.drainAgentWork(id),queue.drainAgentWork(other.sessionId)]);
  assert.deepEqual(starts,[[other.sessionId,"other"]]);
  await store.projectLiveMessageEnd(other.sessionId,"message:other",reference.bindingId,"other","completed");
  assert.equal((await store.cancelQueuedUserMessage({sessionId:id,operationId:b.messageId})).status,"cancelled");
  queue.forgetRuntimeQueuedWork(id,b.messageId);
  for (const input of [b,c]) assert.equal((await store.admitUserMessage(input,{claimIdle:true})).inserted,false);
  assert.deepEqual((await store.readMessageQueue(id)).items.map(item=>item.text),["C"]);
  await queue.setMessageQueuePaused(id,false,pause.generation);
  await queue.drainAgentWork(id);
  assert.equal((await store.getAgentTask(c.messageId)).source.dispatchBlock.code,"PROVIDER_DISABLED");
  assert.deepEqual((await store.readSessionSync(id,null)).page.items,[]);
  enabled=true;
  await queue.drainAgentWork(id);
  await store.projectLiveMessageEnd(id,c.messageId,f.reference.bindingId,"C","completed");
  await queue.tickAgentWorkQueue({forceDiscovery:false});
  assert.deepEqual(starts,[[other.sessionId,"other"],[id,"C"]]);
  assert.deepEqual((await store.readSessionSync(id,null)).page.items.map(item=>item.id),[c.messageId]);
});

for (const live of [false, true]) {
  test(`message dispatch SQL budget: ${live ? "live" : "queued"}`, async t => {
    const sqlCounts = new Int32Array(new SharedArrayBuffer(8));
    const writerGate = new Int32Array(new SharedArrayBuffer(12));
    writerGate[0] = 2; // Measure commits without delaying admission.
    const f = await fixture({ bindRole: true, sqlCounts, writerGate });
    t.after(f.close);
    const { store, reference } = f;
    const input = { ...reliableInput(f), createdAt: new Date().toISOString() };
    const { sessionId, deliveryId } = input;
    const timestamp = input.createdAt;
    sqlCounts.fill(0);
    writerGate[2] = 0;
    let { task } = await store.admitUserMessage(input, live ? { dispatchStartedAt: timestamp } : {});
    if (!live) {
      const state = await store.readRuntimeQueueSnapshot(sessionId, [task.operationId]);
      task = await store.claimIdleUserDispatch(state.queued[0], state.runIdentity);
      assert.equal((await claim(f, input)).allowed, true);
    }
    const result = { delivery: "accepted", turnId: "turn:A" };
    const receipt = await store.recordMessageDispatchReceipt({ sessionId, deliveryId, reference, result, timestamp });
    assert.equal(receipt.operationBound, true);
    await store.settleRuntimeQueueDispatch(task, { state: "started", turnId: result.turnId });
    const cost = [...sqlCounts, writerGate[2]];
    t.diagnostic(`Dispatch SQL [reads, writes, writer transactions]: ${JSON.stringify(cost)}`);
    const limit = live ? [57, 26, 3] : [125, 46, 5];
    assert.ok(cost.every((n, i) => n > 0 && n <= limit[i]), JSON.stringify(cost));
    assert.equal((await store.getAgentTask(task.operationId)).targetTurnId, result.turnId);
  });
}

test("a late turn cannot adopt a message claimed before dispatch", async t => {
  const f = await fixture({ bindRole: true });
  t.after(f.close);
  const input = f.input("new");
  const { task } = await f.store.admitUserMessage(input);
  const claimed = await f.store.claimRuntimeQueueOperation(task);
  assert.ok(claimed.startedAt);
  assert.equal(await f.store.settleRuntimeQueueDispatch(claimed, { state: "started", turnId: "unrelated" }), null);
  assert.equal(await f.store.settleRuntimeQueueDispatch(claimed, { state: "unknown" }), null);
  await f.store.ingestProviderEvent(dispatchEvent(f, "turn.completed", "turn:previous"));
  assert.equal((await f.store.getAgentTask(task.operationId)).targetTurnId, null);
  assert.equal((await f.store.getMessageDelivery(input.deliveryId)).attemptCount, 0);
  const state = await f.store.readRuntimeQueueSnapshot(input.sessionId);
  const prepared = await f.store.prepareRuntimeQueueDispatch(claimed, { observedRun: state.runIdentity });
  assert.equal(prepared.prepared, true);
  assert.equal((await claim(f, input)).allowed, true);
  await f.store.ingestProviderEvent(dispatchEvent(f, "turn.started", "turn:current"));
  assert.equal((await f.store.getAgentTask(task.operationId)).targetTurnId, "turn:current");
});

test("queue SQL costs stay bounded across page sizes and parked recovery ticks", async t => {
  const sqlCounts = new Int32Array(new SharedArrayBuffer(8));
  const f = await fixture({bindRole:true, sqlCounts});
  t.after(f.close);
  const {store} = f, id = "session";
  const costs = {};
  async function sample(label, run) {
    sqlCounts.fill(0);
    const result = await run();
    costs[label] = [...sqlCounts];
    return result;
  }
  const queue = createRuntimeAgentWorkQueue({store, scheduleAgentWorkDrain() {},
    sendUnifiedSessionMessage:()=>assert.fail("parked operations cannot dispatch")});
  const admit = async i => {
    const result = await store.admitUserMessage({...f.input("item-"+i),createdAt:new Date(60000+i).toISOString()});
    queue.registerRuntimeQueuedWork(id,result.task.operationId);
  };
  const page = after=>store.readMessageQueue(id,after);
  assert.equal((await sample("empty",()=>page())).count,0);
  await sample("admit",()=>admit(0));
  assert.equal((await sample("one",()=>page())).count,1);
  await sample("pauseOne",()=>queue.setMessageQueuePaused(id,true,0));
  await sample("resumeOne",()=>queue.setMessageQueuePaused(id,false,1));
  for (let i=1;i<81;i++) await admit(i);
  const initial = await sample("history",()=>store.readSessionSync(id,null));
  assert.deepEqual(initial.page.items,[]);
  const first = await sample("first40",()=>page());
  const second = await sample("next40",()=>page(first.next));
  assert.deepEqual([first.items.length,second.items.length],[40,40]);
  await sample("pause81",()=>queue.setMessageQueuePaused(id,true,2));
  const delta = await sample("delta",()=>store.readSessionSync(id,initial.revision));
  assert.ok(delta.changes.flatMap(c=>c.ops).every(op=>op.op==="queue.update"));
  await sample("park81",()=>queue.tickAgentWorkQueue({forceDiscovery:false}));
  await sample("parkedTick",()=>queue.tickAgentWorkQueue({forceDiscovery:false}));
  await sample("cancel",()=>store.cancelQueuedUserMessage({sessionId:id,operationId:"message:item-0"}));
  await sample("resume80",()=>queue.setMessageQueuePaused(id,false,3));
  t.diagnostic("Worker SQL [reads, writes including command receipts]: "+JSON.stringify(costs));
  assert.deepEqual(costs.empty,[1,0]);
  for (const name of ["one","first40","next40","delta"]) assert.deepEqual(costs[name],[2,0],name);
  assert.deepEqual(costs.parkedTick,[0,0]);
  assert.equal(costs.park81[1],0);
  assert.deepEqual(costs.pause81,costs.pauseOne);
  assert.deepEqual(costs.resume80,costs.resumeOne);
});

test("paused empty queue survives reconnect, idle fast admission, and cancellation", async t => {
  const f = await fixture({bindRole:true});
  t.after(f.close);
  const id = "session";
  const input = {...f.input("idle"),createdAt:new Date().toISOString()};
  const pause = await f.store.setMessageQueuePaused(id,true,0);
  assert.equal(pause.count,0);
  assert.equal((await f.store.admitUserMessage(input,{claimIdle:true})).task.status,"queued");
  assert.equal((await claim(f,input)).code,"MESSAGE_QUEUE_PAUSED");
  const second = new AsyncCorptieStore({...f.paths,readConcurrency:1});
  await second.initialize();
  try {
    const snapshot = await second.readSessionSync(id,null);
    assert.deepEqual(snapshot.page.items,[]);
    assert.equal(snapshot.page.messageQueue.paused,true);
    assert.equal(await second.cancelQueuedUserMessage({sessionId:"other",operationId:input.messageId}),null);
    assert.equal((await second.cancelQueuedUserMessage({sessionId:id,operationId:input.messageId})).status,"cancelled");
    const changes = (await f.store.readSessionSync(id,snapshot.revision)).changes.flatMap(c=>c.ops);
    assert.ok(changes.every(op=>op.op==="queue.update"));
    assert.equal(changes.at(-1).messageQueue.count,0);
    assert.equal(changes.at(-1).messageQueue.paused,true);
    assert.equal((await f.store.setMessageQueuePaused(id,false,1)).paused,false);
  } finally { await second.close(); }
});

test("cold admission commits once, then first background publication releases the durable queue", async t => {
  const f = await fixture({ bindRole: true });
  t.after(f.close);
  const { store } = f;
  const { session, logical } = await store.getSessionReferenceData("logical");
  const reference = { ...f.reference, metadata: { session, logicalRoute: logical } };
  const first = Promise.withResolvers();
  const inventory = () => store.backgroundContextRead(() => store.readContextSessionIds());
  assert.deepEqual(await inventory(), [session.id]);
  assert.ok((await store.readContextMentionTargets()).some(row => row.targetId === logical.logicalSessionId && row.legacyId === session.id));
  let calls = 0, drain;
  const catalog = { catalogVersion: "v1" };
  const cache = createPublishedSessionContexts({ store, catalogService: { snapshot: () => catalog, listeners: new Set() },
    resolveReference: async () => { await first.promise; return reference; },
    sessionToolMetadata: () => ({}), toolHostService: { publishedAttachment: () => ({ fixture: true }) },
    prepareMessage: ref => service.resolveMessageContext(ref, { preparingOrdinary: true, directUserIntentContext: null }),
    published: id => queue.contextPublished(id), report: assert.fail });
  t.after(() => cache.close());
  const registry = { supports: () => true, invoke(_provider, _capability, _ref, _message, context) {
    assert.match(context.sessionContext.prompt, /corptie_message_presentation/);
    assert.deepEqual(context.publishedToolOptions, { fixture: true });
    calls++;
    return { turnId: "cold-turn", delivery: "accepted" };
  } };
  const service = createSessionApplicationComposition({ store, publishedContexts: cache, agentProviderRegistry: registry,
    resolvePublishedMentions: cache.resolveMentions, mcpAssignmentRevisionForAgent: () => null,
    resolveContextReferences: (id, options) => new AsyncSessionContextReferenceService({ store }).resolve(id, options),
    sessionBindingRepository: { resolve: () => reference } });
  const schedule = id => { drain = queue.drainAgentWork(id); };
  const queue = createRuntimeAgentWorkQueue({ store, hasDispatchContext: ref => Boolean(cache.current(ref)),
    scheduleAgentWorkDrain: schedule, providerDispatchDecision: () => ({ allowed: true, supportsNoTools: true }),
    sendUnifiedSessionMessage: (...args) => operation.sendUnifiedSessionMessage(...args) });
  const operation = createSessionMessageOperation({ store, requireSessionReference: () => reference,
    sessionBindingReadinessProbe: { activeReference: () => reference, verify: () => ({ ready: true }) },
    sessionApplicationService: service, agentProviderRegistry: registry, collaborationCore: { getAgentForSession: () => ({ agentId: session.agentId }) },
    scheduleAgentWorkDrain: schedule, registerRuntimeQueuedWork: queue.registerRuntimeQueuedWork,
    publishProviderEventOutbox() {}, decorateSessionForClient: () => ({ readiness: "ready" }),
    providerTurnResponseWatchdog: { watch() {} }, emitEvent() {}, now: () => new Date().toISOString() });
  cache.start();
  const input = reliableInput(f);
  const receipt = await operation.admitReliableMessage(session.id, input.content, input.source);
  assert.equal(receipt.accepted, true);
  await drain;
  assert.equal((await store.getAgentTask(receipt.task.operationId)).status, "queued");
  assert.equal(calls, 0);
  first.resolve();
  await cache.read(reference);
  await drain;
  assert.equal(calls, 1);
  const replay = await operation.admitReliableMessage(session.id, input.content, input.source);
  assert.equal(replay.task.operationId, receipt.task.operationId);
  assert.equal(calls, 1);
});

test("active admission reserves one sender in its message transaction and leaves subsequent work queued", async t => {
  const f = await fixture({ bindRole: true });
  t.after(f.close);
  const input = { ...reliableInput(f), createdAt: new Date().toISOString() };
  const first = await f.store.admitUserMessage(input, { claimIdle: true });
  assert.equal(first.inserted, true);
  assert.equal(first.task.status, "running");
  assert.equal(first.task.source.runtimeDispatchAttempted, true);
  assert.equal(first.outbox, null);
  assert.equal((await f.store.admitUserMessage(input, { claimIdle: true })).inserted, false);
  const second = await f.store.admitUserMessage({ ...reliableInput(f, "following"), createdAt: input.createdAt }, { claimIdle: true });
  assert.equal(second.task.status, "queued");
  assert.ok(second.outbox);
  assert.equal(first.delivery.status, "dispatching");
  assert.equal(first.delivery.attemptCount, 1);
  assert.equal((await claim(f, input)).allowed, false);
});

for (const rollback of [false, true]) test(`Provider and subscribers receive live input while SQLite ${rollback ? "rolls back" : "commits"}`, { timeout: 115000 }, async t => {
  const writerGate = new Int32Array(new SharedArrayBuffer(4));
  const f = await fixture({ bindRole: true, writerGate });
  t.after(f.close);
  const started = Promise.withResolvers(), settled = Promise.withResolvers();
  const { session, logical, preparedMessagePolicy } = await f.store.getSessionReferenceData("logical", { prepareMessage: true });
  const reference = { ...f.reference, requestedSessionId: "logical", preparedMessagePolicy, metadata: { session, logicalRoute: logical } };
  let sends = 0, audits = 0, routeReads = 0, authorizationReads = 0;
  const store = new Proxy({}, { get(overrides, key) {
    if (Object.hasOwn(overrides, key)) return overrides[key];
    const value = f.store[key];
    return typeof value === "function" ? value.bind(f.store) : value;
  } });
  store.stageActiveMessageAudits = async (...args) => { audits++; return f.store.stageActiveMessageAudits(...args); };
  store.beginMessageDispatch = () => assert.fail("the admission transaction already owns this dispatch");
  store.readRuntimeQueueSnapshot = () => assert.fail("active admission must not rediscover the queue");
  store.command = async (method,...args) => {
    const result = await f.store.command(method,...args);
    if (method === "settleRuntimeQueueDispatch") settled.resolve(result);
    return result;
  };
  store.conversationPersistence = new ConversationPersistence(store, {root:f.paths.dataRoot, activeReference:()=>reference});
  const routes = new Map([["session", ["first","second"].map(botId => ({id:botId,botId,chatId:botId,title:"Messages",status:"running"}))]]);
  const bots = new FeishuGatewayManager({store:{enabledFeishuAssignments:async () => routes}});
  let sendAt, providerMs, clientsMs, botsMs;
  const botFrames = [];
  bots.sendText = async (id) => { botFrames.push([id,"message"]); return []; };
  bots.sendCard = async (id) => { botFrames.push([id,"card"]); botsMs = performance.now() - sendAt; return {}; };
  const publishSessionItem = (id,item) => { gateway.sessionSync.publishItem(id,item); bots.forwardUpdate(id,[item]); };
  const registry = {
    supports: () => true,
    invoke(_provider, _capability, target, message, context) {
      context.assertDispatchCurrent();
      sends++;
      providerMs = performance.now() - sendAt;
      started.resolve({ target, message, evidence: context.directUserIntentContext });
      return { turnId: "native-turn", delivery: "accepted" };
    }
  };
  store.assertSessionMessageDispatchAllowed = (...args) => {
    authorizationReads++;
    return f.store.assertSessionMessageDispatchAllowed(...args);
  };
  const service = createSessionApplicationComposition({
    store, agentProviderRegistry: registry, sessionBindingRepository: { resolve() { routeReads++; return reference; } },
    memoryRecallService: new AsyncMemoryRecallService({ store, hubService: new HubService({ store }) }),
    resolveContextReferences: async () => null, mcpAssignmentRevisionForAgent: () => null
  });
  const readiness = { activeReference: () => reference, dispatchGuard: () => () => {}, verify: () => ({ ready: true }) };
  const queue = createRuntimeAgentWorkQueue({ store, sendUnifiedSessionMessage: (...args) => operation.sendUnifiedSessionMessage(...args) });
  const operation = createSessionMessageOperation({ store, publishSessionItem, requireSessionReference: () => reference,
    sessionBindingReadinessProbe: readiness, agentProviderRegistry: registry, sessionApplicationService: service,
    collaborationCore: { getAgentForSession: () => assert.fail("role is verified in the reservation") },
    admitActiveUserMessage: queue.admitActiveUserMessage, readDeviceMessageGrant: () => 1,
    providerTurnResponseWatchdog: { watch() {} }, emitEvent() {}, now: () => new Date().toISOString()
  });
  const sessionAPI = new ClientSessionAPI({ store, messageStore: store, admitReliableMessage: operation.admitReliableMessage,
    readSession: id => store.getSessionReferenceData(id),
    captureActiveMessageBinding: operation.captureActiveMessageBinding });
  const token = "a".repeat(43);
  const gateway = new ClientDeviceGateway({ state: { serverId: "test" }, checkAdmin: value => value === token }, { sessionAPI });
  const native = !rollback && process.env.CORPTIE_NATIVE_SEND_PROBE === "1";
  const clickGate = Promise.withResolvers(), nativeResult = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    if (native && req.url === "/probe-click") return clickGate.resolve(res);
    if (native && req.url === "/probe-finish") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      nativeResult.resolve(JSON.parse(Buffer.concat(chunks)));
    }
    res.end();
  });
  server.on("upgrade", (request, socket, head) => gateway.sessionSync.upgrade(request, socket, head));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/api/session-sync`, "corptie.session.v1",
    { headers: { authorization: "Bearer " + token, "x-corptie-local-client": "desktop" } });
  try {
    await once(ws, "open");
    async function exchange(frame) {
      const response = once(ws, "message");
      ws.send(JSON.stringify(frame));
      return JSON.parse((await response)[0]);
    }
    assert.equal((await exchange({ type: "hello","version":1,"interactionVersion":1 })).type, "ready");
    const frames = [];
    for (const label of ["desktop","mobile"]) {
      const sub = new WebSocket(ws.url, "corptie.session.v1",
        {headers:{authorization:"Bearer "+token,"x-corptie-local-client":"desktop"}});
      t.after(() => sub.terminate());
      const caught = Promise.withResolvers();
      sub.on("message", raw => {
        const frame = JSON.parse(raw);
        if (frame.type === "ready") sub.send(JSON.stringify({type:"subscribe",scope:"session",subscriptionId:label,sessionId:"session",live:true}));
        if (frame.type === "caughtUp") caught.resolve();
        if (frame.type === "error") caught.reject(new Error(JSON.stringify(frame.error)));
        if (frame.type === "live") { frames.push([label,frame.operation.item.type]); clientsMs = performance.now() - sendAt; }
      });
      await once(sub,"open");
      sub.send(JSON.stringify({type:"hello","version":1,"interactionVersion":1}));
      await caught.promise;
      ws.once("close", () => sub.terminate());
    }
    assert.deepEqual(await f.store.readOrdinaryMessageScope(session.id, false), {busy:false});
    reference.ordinaryDispatch = {sessionContext:await service.prepareOrdinaryMessage(reference),epoch:f.store.ordinaryMessageEpoch(reference)};
    const nativeRun = native && promisify(execFile)("swift", ["test", "--skip-build", "--package-path",
      fileURLToPath(new URL("../../../packages/CorptieClientCore", import.meta.url)), "--filter", "testNativeSenderAgainstBlockedWorker"], {
      env: {...process.env, CORPTIE_TEST_BLOCKED_WORKER_PORT: String(server.address().port)}, timeout: 105000
    });
    if (native) nativeRun.catch(error => { clickGate.reject(error); nativeResult.reject(error); });
    nativeResult.promise.catch(() => {});
    const click = native && await clickGate.promise;
    const io = {reads:[], writes:[]};
    for (const [name,list] of [["query",io.reads],["command",io.writes]]) {
      const original = f.store[name].bind(f.store);
      f.store[name] = (method,...args) => { list.push(method); return original(method,...args); };
    }
    if (!rollback && process.env.CORPTIE_IDLE_IO_PROBE === "1") {
      const at = performance.now();
      const tick = setInterval(() => queue.tickAgentWorkQueue({forceDiscovery:false}),2000);
      try { await new Promise(resolve => setTimeout(resolve,60000)); } finally { clearInterval(tick); }
      console.info("[session-idle]",JSON.stringify({ms:Math.round(performance.now()-at),...io}));
      assert.deepEqual(io,{reads:[],writes:[]});
    }
    let blocking;
    if (!rollback) {
      Atomics.store(writerGate,0,4);
      // An absent erasure job completes without a writer. Block a real update.
      blocking = f.store.setRuntimeState("test:unrelated-writer", { active: true });
      const gateDeadline = Date.now() + 5000;
      while (Atomics.load(writerGate,0) === 4 && Date.now() < gateDeadline) await new Promise(resolve => setTimeout(resolve,5));
      assert.equal(Atomics.load(writerGate,0), 1);
    }
    const commandId = native ? "00000000-0000-4000-8000-000000000001" : "direct-test";
    const command = { type: "command", operation: "send", commandId, sessionId: "logical",
      params: { clientMessageId: native ? "message:" + commandId : "local", createdAt: new Date().toISOString(), text: "hello" } };
    io.reads.length = 0; io.writes.length = 0;
    sendAt = performance.now();
    if (native) click.end(command.params.createdAt);
    const pendingReceipt = native ? nativeResult.promise.then(result => ({
      status:"accepted", messageId:result.messageId, receivedMs:result.finish-result.click,
      clickOffset:result.click-(performance.timeOrigin+sendAt)
    })) : exchange(command).then(frame => ({...frame, receivedMs:performance.now()-sendAt}));
    const deadline = Date.now() + 5000;
    while (!Atomics.load(writerGate, 0) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(Atomics.load(writerGate, 0), 1);
    const receipt = await pendingReceipt;
    assert.deepEqual(store.conversationPersistence.live(session.id).map(view => view.item.text), ["hello"]);
    assert.equal(receipt.status,"accepted",JSON.stringify(receipt));
    await started.promise;
    while (frames.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve,1));
    assert.equal(frames.length, 2);
    const liveReceipt = await sessionAPI.receipt({deviceId:"desktop-session-sync"}, sessionSyncRequestId(command.commandId), true);
    assert.equal(liveReceipt.sessionId, command.sessionId);
    assert.equal(liveReceipt.messageId, receipt.messageId);
    assert.deepEqual(io.reads,[]);
    console.info("[ordinary-send]", JSON.stringify({native, clickMs:0, providerMs:providerMs-(receipt.clickOffset ?? 0),
      subscribersMs:clientsMs-(receipt.clickOffset ?? 0), senderMs:receipt.receivedMs,...io}));
    const broker = new McpInteractionBroker({publishSessionItem,store:{
      readMcpInteractionRoute: async () => ({logical,session,binding:reference,turnId:"native-turn"}),
      createMcpInteractionItem: (_metadata,item) => f.store.upsertTimelineItemProjection("session",item),
      settleMcpInteractionItem: async () => {}
    }});
    const cancel = new AbortController();
    const prompt = broker.request({metadata:{},request:{message:"Choose",requestedSchema:{type:"object",properties:{}}},signal:cancel.signal});
    prompt.catch(() => {});
    const channels = new AsyncSessionChannelService({store:f.store,publishSessionItem});
    const channel = channels.requestChannel({requestingSessionId:"logical",idempotencyKey:"channel-live",
      body:"Discuss the proposal", title:"Review", targetProjectId:"project", sessionAgentId:"agent"});
    channel.catch(() => {});
    while ((frames.length < 6 || botFrames.length < 6) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve,10));
    assert.deepEqual(frames.sort(),[["desktop","collaborationConfirmation"],["mobile","collaborationConfirmation"],["desktop","userInput"],["desktop","userMessage"],["mobile","userInput"],["mobile","userMessage"]].sort());
    assert.deepEqual(botFrames.sort(),[["first","card"],["second","card"],["first","card"],["second","card"],["first","message"],["second","message"]].sort());
    assert.equal(Atomics.load(writerGate,0),1);
    assert.equal(sends,1);
    if (!rollback) {
      await new Promise(resolve => setTimeout(resolve, 5100));
      assert.equal(Atomics.load(writerGate,0),1);
      console.info("[blocked-writer-fanout]", JSON.stringify({providerMs:Math.round(providerMs),
        bothClientsMs:Math.round(clientsMs),bothBotsMs:Math.round(botsMs),beforeReleaseMs:Math.round(performance.now()-sendAt)}));
    }
    cancel.abort();
    const ingestion = new AsyncProviderEventIngestionService({ store, liveAdmissionForEvent: queue.liveAdmissionForEvent });
    const echo = rollback && ingestion.ingest({ ...dispatchEvent(f, "user.message.accepted", "native-turn"),
      itemId: "native-user", payload: { item: { id: "native-user", turnId: "native-turn", type: "userMessage", text: "hello" } } });
    Atomics.store(writerGate, 0, rollback ? 3 : 2);
    Atomics.notify(writerGate, 0);
    await blocking;
    await prompt;
    assert.equal((await channel).status,"pending");
    if (rollback) {
      assert.equal((await exchange(command)).messageId, receipt.messageId);
      assert.equal((await echo).status, "applied");
      await queue.flushLiveWrites();
      assert.equal((await f.store.getRunningAgentTaskForSession("session")).targetTurnId, "native-turn");
      const answer = { id: "answer", type: "agentMessage", turnId: "native-turn", text: "reply",
        status: "completed", presentationRole: "final_answer" };
      await ingestion.ingest({ ...dispatchEvent(f, "assistant.message.completed", answer.turnId),
        itemId: answer.id, payload: { item: answer } });
      await ingestion.ingest(dispatchEvent(f, "turn.completed", answer.turnId));
      const {page} = await f.store.readSessionSync("logical", null, true);
      assert.deepEqual(page.items.filter(item => ["userMessage", "agentMessage"].includes(item.type))
        .map(item => [item.id, item.text]), [[receipt.messageId, "hello"], ["answer", "reply"]]);
      assert.equal((await f.store.readReliableMessageIntent("desktop-session-sync", sessionSyncRequestId(commandId), true))
        .receipt.messageId, receipt.messageId);
      assert.equal(sends, 1);
      return;
    }
    assert.equal(receipt.status, "accepted", JSON.stringify(receipt));
    const { target, message, evidence } = await started.promise;
    assert.equal(routeReads, 0);
    assert.equal(authorizationReads, 1);
    assert.equal(target.providerSessionId, reference.providerSessionId);
    assert.equal(message.text, "hello");
    assert.equal(evidence, undefined);
    assert.equal(audits, 1);
    assert.equal((await exchange(command)).messageId, receipt.messageId);
    const recovered = await sessionAPI.receipt({ deviceId: "desktop-session-sync" }, sessionSyncRequestId(command.commandId), true);
    assert.equal(recovered.sessionId, command.sessionId);
    assert.equal(recovered.messageId, receipt.messageId);
    assert.equal(sends, 1);
    assert.equal((await settled.promise).targetTurnId, "native-turn");
    if (native) await nativeRun;
  } finally {
    Atomics.store(writerGate, 0, 2);
    Atomics.notify(writerGate, 0);
    ws.terminate();
    await new Promise(resolve => server.close(resolve));
  }
});

test("prepared Session execution policy is scoped to the verified route and rejected after a scope mismatch", async t => {
  const f = await fixture({ bindRole: true });
  t.after(f.close);
  const prepared = await f.store.getSessionReferenceData("logical", { includeReadinessContract: true, prepareMessage: true });
  assert.deepEqual(prepared.preparedMessagePolicy, { executionPolicy: null });
  const operation = { kind: "user", source: { type: "remote-client" } };
  assert.equal(await f.store.assertSessionMessageDispatchAllowed(f.reference, operation, prepared.preparedMessagePolicy), true);
  await assert.rejects(f.store.assertSessionMessageDispatchAllowed(f.reference, operation, { executionPolicy: "delegated-session" }),
    { code: "SESSION_BINDING_CHANGED" });
  await assert.rejects(f.store.assertSessionMessageDispatchAllowed({ ...f.reference, routingVersion: 809 }, operation, null),
    { code: "SESSION_BINDING_CHANGED" });
});

test("a Session in recovery cannot issue or use a prepared message policy", async t => {
  const f = await fixture({ recovery: true });
  t.after(f.close);
  const prepared = await f.store.getSessionReferenceData("logical", { prepareMessage: true });
  assert.equal(prepared.preparedMessagePolicy, undefined);
  await assert.rejects(f.store.assertSessionMessageDispatchAllowed(f.reference, { kind: "user" }, null),
    { code: "SESSION_BUSY", reason: "sessionRecovery" });
});

test("an unbound role cannot reserve native execution", async t => {
  const f = await fixture();
  t.after(f.close);
  const next = { ...reliableInput(f, "revoked"), createdAt: new Date().toISOString() };
  for (const claimIdle of [true, false]) {
    await assert.rejects(f.store.admitUserMessage(next, { claimIdle, requireBoundRole: true }),
      { code: "AGENT_WORK_BINDING_CHANGED" });
    assert.equal(await f.store.getMessageDelivery(next.deliveryId), null);
  }
});

test("recording a live dispatch creates no runnable queue entry even after duplicate admission", async t => {
  const f = await fixture();
  t.after(f.close);
  const input = reliableInput(f);
  const dispatchStartedAt = new Date().toISOString();
  const recorded = await f.store.admitUserMessage(input, { dispatchStartedAt });
  assert.equal(recorded.task.status, "running");
  assert.equal(recorded.task.source.runtimeDispatchAttempted, true);
  assert.equal(recorded.outbox, null);
  assert.equal(recorded.delivery.status, "dispatching");
  assert.equal(recorded.delivery.attemptCount, 1);
  assert.equal(recorded.delivery.lastAttemptAt, dispatchStartedAt);
  assert.equal((await f.store.admitUserMessage(input)).inserted, false);
  const snapshot = await f.store.readRuntimeQueueSnapshot(input.sessionId, [input.messageId]);
  assert.deepEqual(snapshot.queued, []);
  assert.equal(snapshot.running.operationId, input.messageId);
  const result = await f.store.recordMessageDispatchReceipt({
    sessionId: input.sessionId, deliveryId: input.deliveryId, reference: f.reference,
    result: { delivery: "accepted", turnId: "native" }, timestamp: dispatchStartedAt
  });
  assert.equal(result.operationBound, true);
  assert.equal((await f.store.getAgentTask(input.messageId)).targetTurnId, "native");
});

test("restart between a live dispatch and its receipt never requeues the message", async t => {
  const f = await fixture();
  t.after(f.close);
  const input = reliableInput(f);
  const dispatchStartedAt = new Date().toISOString();
  await f.store.admitUserMessage(input, { dispatchStartedAt });
  const other = reliableInput(f, "second-request");
  await assert.rejects(f.store.admitUserMessage(other, { dispatchStartedAt }), { code: "SESSION_BUSY" });
  assert.equal(await f.store.getMessageDelivery(other.deliveryId), null);
  assert.equal((await f.store.readReliableMessageIntent("device", "second-request")).record, null);
  const { queued } = await recoverStartupExecutionOffMainThread(f.paths);
  assert.deepEqual(queued, []);
  const delivery = await f.store.getMessageDelivery(input.deliveryId);
  assert.equal(delivery.attemptCount, 1);
  assert.notEqual(delivery.status, "queued");
  const snapshot = await f.store.readRuntimeQueueSnapshot(input.sessionId, [input.messageId]);
  assert.deepEqual(snapshot.queued, []);
});

test("message admission rechecks binding generation and commits no partial projection on refusal", async () => {
  const f = await fixture();
  try {
    for (const patch of [{ bindingId: "stale" }, { routingVersion: 99 }, { providerSessionId: "wrong-native" }]) {
      const input = f.input("stale");
      await assert.rejects(f.store.admitUserMessage({ ...input, binding: { ...input.binding, ...patch } }), { code: "STALE_WORKSPACE_ROUTE" });
      assert.equal(await f.store.getMessageDelivery(input.deliveryId), null);
      assert.equal(await f.store.getAgentTask(input.messageId), null);
      assert.equal(await f.store.getSessionItem(input.sessionId, input.messageId), null);
    }
  } finally { await f.close(); }
});

test("reliable admission survives recovery and replay reconciles identical intent across reimported images", async () => {
  const f = await fixture({ recovery: true, legacyCommandSchema: true });
  try {
    await f.store.initializeReliableMessageSchema(); // Idempotent legacy schema upgrade.
    const input = reliableInput(f, "request-recovery", [{ managedPath: "image:first" }]);
    assert.equal((await f.store.admitUserMessage(input)).inserted, true);
    const replay = await f.store.admitUserMessage({ ...input, binding: { ...input.binding, bindingId: "stale-after-commit" },
      content: { ...input.content, images: [{ managedPath: "image:second-import" }] } });
    assert.equal(replay.inserted, false);
    assert.equal(replay.message.images[0].managedPath, "image:first");
    assert.equal((await f.store.readReliableMessageIntent("device", "request-recovery")).receipt.messageId, input.messageId);
    await assert.rejects(f.store.admitUserMessage({ ...input, source: { ...input.source,
      clientReceipt: { ...input.source.clientReceipt, payloadHash: "different-content" } } }), { code: "IDEMPOTENCY_CONFLICT" });
    assert.equal((await claim(f, input)).allowed, false, "recovery admission cannot dispatch before readiness");
    const desktop = f.input("ordinary-during-recovery");
    assert.equal((await f.store.admitUserMessage(desktop)).inserted, true);
    assert.equal((await claim(f, desktop)).allowed, false);
    const scheduled = { ...f.input("scheduled-during-recovery"), source: {type:"scheduled_session_task", automationId:"schedule"} };
    await assert.rejects(f.store.admitUserMessage(scheduled), { code: "STALE_WORKSPACE_ROUTE" });
  } finally { await f.close(); }
});

test("diagnostics identify the transaction owner and the writer attempting BEGIN IMMEDIATE", async () => {
  const { databaseActivity } = await import("../src/store/databaseWorkerActivity.mjs");
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const f = await fixture({ writerGate: gate });
  const owner = f.store.admitUserMessage(f.input("holding"));
  let waiter;
  try {
    const deadline = Date.now() + 3000;
    while (!Atomics.load(gate, 0) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(Atomics.load(gate, 0), 1);
    waiter = f.store.setRuntimeState("contending", 1);
    let workers;
    do {
      workers = databaseActivity(f.paths.dbPath);
      if (workers.some(w => w.writeTransaction === "begin_immediate")) break;
      await new Promise(resolve => setTimeout(resolve, 5));
    } while (Date.now() < deadline);
    assert.ok(workers.some(w => w.method === "admitUserMessage" && w.writeTransaction === "acquired"));
    assert.ok(workers.some(w => w.method === "setRuntimeState" && w.writeTransaction === "begin_immediate"));
  } finally {
    Atomics.store(gate, 0, 2);
    Atomics.notify(gate, 0);
    try { await Promise.all([owner, waiter]); } finally { await f.close(); }
  }
});

test("independent writes commit while a writer is paused before BEGIN IMMEDIATE", async () => {
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const f = await fixture({ writerGate: gate });
  let first, successor;
  try {
    Atomics.store(gate, 0, 4);
    first = f.store.setRuntimeState("ordered", 1);
    const deadline = Date.now() + 3000;
    while (Atomics.load(gate, 0) === 4 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(Atomics.load(gate, 0), 1);
    successor = f.store.setRuntimeState("ordered", 2);
    await f.store.setRuntimeState("independent", 3);
    assert.equal(await f.store.getRuntimeState("independent"), 3);
    assert.equal(await f.store.getRuntimeState("ordered"), null);
  } finally {
    Atomics.store(gate, 0, 2);
    Atomics.notify(gate, 0);
    try {
      await Promise.all([first, successor]);
      if (successor) assert.equal(await f.store.getRuntimeState("ordered"), 2);
    } finally { await f.close(); }
  }
});

test("SQLite serializes concurrent dispatch claims for a Session before Provider events arrive", async () => {
  const f = await fixture();
  try {
    const one = f.input("one"), two = f.input("two");
    await f.store.admitUserMessage(one); await f.store.admitUserMessage(two);
    const claims = await Promise.all([claim(f, one), claim(f, two)]);
    assert.equal(claims.filter(result => result.allowed).length, 1);
    assert.equal(claims.find(result => !result.allowed).code, "SESSION_BUSY");
    const winner = claims[0].allowed ? one : two;
    assert.equal((await claim(f, winner)).allowed, false);
    assert.equal((await f.store.getMessageDelivery(winner.deliveryId)).attemptCount, 1);
  } finally { await f.close(); }
});

for (const first of ["withdraw", "dispatch"]) test(`withdrawal and dispatch have a single atomic winner: ${first} first`, async () => {
  const f = await fixture();
  try {
    const input = f.input(first); await f.store.admitUserMessage(input);
    assert.equal((await f.store.userMessageWithdrawalEligibility(input.sessionId, input.messageId)).available, true);
    const withdraw = () => f.store.withdrawUnreceivedUserMessage(input.sessionId, input.messageId);
    const results = await Promise.allSettled(first === "withdraw" ? [withdraw(), claim(f, input)] : [claim(f, input), withdraw()]);
    assert.equal(results[0].status, "fulfilled");
    if (first === "withdraw") {
      assert.equal(results[0].value.status, "withdrawn");
      assert.equal(results[1].value.allowed, false);
      assert.equal((await f.store.getMessageDelivery(input.deliveryId)).attemptCount, 0);
    } else {
      assert.equal(results[0].value.allowed, true);
      assert.equal(results[1].status, "rejected");
      assert.equal(results[1].reason.code, "MESSAGE_MAY_HAVE_BEEN_RECEIVED");
      assert.equal((await f.store.getSessionItem(input.sessionId, input.messageId)).text, first);
    }
  } finally { await f.close(); }
});

test("cancel and delete retain durable identity and prevent reliable receipt resurrection", async () => {
  const f = await fixture();
  try {
    const input = reliableInput(f); await f.store.admitUserMessage(input);
    await f.store.cancelQueuedUserMessage({ sessionId: input.sessionId, operationId: input.messageId });
    assert.equal((await f.store.getMessageDelivery(input.deliveryId)).status, "cancelled");
    assert.equal((await f.store.deleteUnreceivedUserMessage(input.sessionId, input.messageId)).status, "deleted");
    assert.equal(await f.store.getSessionItem(input.sessionId, input.messageId), null);
    assert.equal((await f.store.readReliableMessageIntent("device", "request-one")).deleted, true);
    await assert.rejects(f.store.admitUserMessage(input), { code: "MESSAGE_DELETED" });
  } finally { await f.close(); }
});

for (const method of ["beginMessageDispatch", "recordMessageDispatchReceipt"]) {
  test(`a lost committed ${method} acknowledgement is recovered from its receipt without repeating Provider submission`, async () => {
    const f = await fixture({ claimedMessage: method, fault: { method, delayMs: 800 } });
    let sends = 0, monitors = 0;
    try {
      const input = f.input(method); await f.store.admitUserMessage(input);
      const reference = { ...f.reference, metadata: { session: await f.store.getSession("session") } };
      const operation = createSessionMessageOperation({ store: f.store, requireSessionReference: async () => reference,
        sessionApplicationService: { sendMessage: async () => { sends++; return { turnId: "turn", delivery: "accepted" }; } },
        sessionBindingReadinessProbe: { verify: async () => ({ ready: true }), invalidateBinding: () => assert.fail("database failure is not Provider failure") },
        providerTurnResponseWatchdog: { watch: () => monitors++ }, emitEvent: () => {}, now: () => new Date().toISOString() });
      // The acknowledgement never arrived, but the receipt did: the caller gets
      // the committed result instead of an undecided outcome, so the command
      // continues exactly once and nothing is compensated.
      await operation.sendUnifiedSessionMessage("session", input.text, { deliveryId: input.deliveryId },
        { fromAgentWorkQueue: true });
      assert.equal(sends, 1);
      assert.equal(monitors, 1);
      const delivery = await f.store.getMessageDelivery(input.deliveryId);
      assert.equal(delivery.status, "processing");
      assert.equal(delivery.attemptCount, 1);
      const work = await f.store.getAgentTask(input.messageId);
      assert.equal(work.status, "running");
      assert.equal(work.targetTurnId, "turn");
      await assert.rejects(operation.sendUnifiedSessionMessage("session", input.text, { deliveryId: input.deliveryId },
        { fromAgentWorkQueue: true }), error => ["MESSAGE_DELIVERY_ALREADY_CLAIMED", "SESSION_BUSY"].includes(error.code));
      assert.equal(sends, 1);
    } finally { await f.close(); }
  });
}

test("bound sessions publish changed items across the Store worker without fetching a page", async () => {
  const f = await fixture();
  try {
    const {store} = f;
    const changes = [];
    store.setTimelineDirtyListener(change => changes.push(change));
    const at = new Date().toISOString();
    await store.createFeishuBot({id:"bot", name:"bot", profile:"local", enabled:true});
    await store.replaceFeishuPairingCode({id:"pair", botId:"bot", codeHash:"hash", createdAt:at,
      expiresAt:new Date(Date.now()+60000).toISOString()});
    await store.consumeFeishuPairingCode("hash",{id:"binding-f",botId:"bot",openId:"owner",chatId:"chat"});
    assert.equal((await store.enabledFeishuAssignments()).size, 0);
    await store.assignFeishuSession({id:"assignment",botId:"bot",bindingId:"binding-f",sessionId:"session",assignedAt:at});
    const [route] = (await store.enabledFeishuAssignments()).get("session");
    assert.equal(route.chatId,"chat");
    const item = {id:"reply",type:"agentMessage",text:"answer",turnStatus:"completed",presentationRole:"final_answer"};
    await store.upsertTimelineItemProjection("session", item);
    assert.equal(changes.at(-1).items[0].id,"reply");
    await store.releaseFeishuAssignment("bot");
    await store.upsertTimelineItemProjection("session", {...item, id:"later"});
    assert.equal(changes.at(-1).items, undefined);
  } finally {await f.close();}
});

test("live turn completion sends the queued successor once while the shared writer is blocked", {timeout:120000}, async t => {
  const count = Number(process.env.CORPTIE_PAIR_COUNT ?? 1);
  const blocked = process.env.CORPTIE_PAIR_WRITER !== "normal";
  const gate = new Int32Array(new SharedArrayBuffer(12));
  Atomics.store(gate, 0, 2);
  const f = await fixture({pairCount:count+1, writerGate:gate});
  f.store.conversationPersistence = new ConversationPersistence(f.store, {root:f.paths.dataRoot});
  t.after(f.close);
  const {store} = f;
  const refs = new Map(), calls = new Map(), receipts = new Map(), sent = new Map(), ends = new Map();
  const errors = [], subscribed = [new Map(), new Map()], terminalJobs = [];
  const ref = id => refs.get(id);
  const now = () => new Date().toISOString();
  const registry = new AgentProviderRegistry([createClaudeAcpProvider({send(_physicalId, message, context) {
    context.assertDispatchCurrent();
    const history = calls.get(message.text) ?? [];
    history.push(performance.now());
    calls.set(message.text, history);
    return {turnId:message.text, delivery:"accepted"};
  }})]);
  const service = createSessionApplicationComposition({store, agentProviderRegistry:registry,
    sessionBindingRepository:{resolve:ref}, memoryRecallService:new AsyncMemoryRecallService({store, hubService:new HubService({store})}),
    resolveContextReferences:async()=>null, mcpAssignmentRevisionForAgent:()=>null});
  const readiness = new SessionBindingReadinessProbe({
    ordinaryMessageEpoch: reference => store.ordinaryMessageEpoch(reference),
    assertOrdinarySendAllowed: reference => store.assertOrdinarySendAllowed(reference),
    probe: async () => ({ready: true}),
    resolveReference: async (id, {prepareMessage} = {}) => {
      if (!prepareMessage) return {...ref(id)};
      return store.prepareOrdinaryReference(async () => {
        const {session, logical, preparedMessagePolicy} = await store.getSessionReferenceData(id, {prepareMessage:true});
        const reference = {...ref(id), metadata:{session, logicalRoute:logical}, preparedMessagePolicy};
        const scope = await store.readOrdinaryMessageScope(reference.sessionId, false);
        reference.ordinaryScopeEpoch = store.ordinaryMessageEpoch(reference);
        if (scope) reference.ordinaryDispatch = {...scope, epoch: reference.ordinaryScopeEpoch,
          sessionContext: await service.prepareOrdinaryMessage(reference)};
        return reference;
      });
    }
  });
  const queue = createRuntimeAgentWorkQueue({store, publishLiveTerminal:(...args)=>statePublisher.publishLiveTerminal(...args),
    sendUnifiedSessionMessage:(...args)=>operation.sendUnifiedSessionMessage(...args)});
  const operation = createSessionMessageOperation({store, agentProviderRegistry:registry, sessionApplicationService:service,
    requireSessionReference:ref, sessionBindingReadinessProbe:readiness,
    collaborationCore:{getAgentForSession:()=>assert.fail("cold lookup")}, admitActiveUserMessage:queue.admitActiveUserMessage,
    publishSessionItem:(id,item)=>gateway.sessionSync.publishItem(id,item), readDeviceMessageGrant:()=>1,
    providerTurnResponseWatchdog:{watch(){}}, emitEvent(){}, now});
  const sessionAPI = new ClientSessionAPI({store, messageStore:store, readSession:id=>store.getSessionReferenceData(id),
    admitReliableMessage:operation.admitReliableMessage,captureActiveMessageBinding:operation.captureActiveMessageBinding});
  const token = "a".repeat(43);
  const gateway = new ClientDeviceGateway({state:{serverId:"local"},checkAdmin:value=>value===token},{sessionAPI});
  const catchUp = Promise.withResolvers();
  const statePublisher = createStateSyncPublisher({});
  const server = createServer((request, response) => handleStateSyncHttpRequest({
    request, response, url: new URL(request.url, "http://127.0.0.1"), ...statePublisher,
    stateSyncService: { changesAfter: () => catchUp.promise }
  }));
  const liveReaders = [];
  t.after(() => { catchUp.resolve({ revision: 0, baseRevision: 0 }); server.closeAllConnections(); });
  const sockets = [];
  server.on("upgrade",(req,socket,head)=>gateway.sessionSync.upgrade(req,socket,head));
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const receiver = createClaudeNotificationReceiver({store,now,publishLiveProviderEvent(provider, physicalId, map) {
      routeLiveProviderTerminal(provider, physicalId, map, queue.receiveLiveProviderEvent,
        {activeProviderReference: () => null}, statePublisher.publishLiveTerminal);
    },
    sessionStateDiagnostics:{record(){}},providerEventIngestion:new AsyncProviderEventIngestionService({store}),
    handleCommittedProviderTerminalLifecycle:async()=>{}});
  const wait = async predicate => {
    const limit = performance.now()+30000;
    while (!predicate()) {
      assert.deepEqual(errors,[]);
      assert(performance.now()<limit,"timed out waiting for pair test");
      await new Promise(resolve=>setTimeout(resolve,2));
    }
  };
  const frame = (ws,body)=>ws.send(JSON.stringify(body));
  async function connect() {
    const ws = new WebSocket("ws://127.0.0.1:"+server.address().port+"/api/session-sync","corptie.session.v1",
      {headers:{authorization:"Bearer "+token,"x-corptie-local-client":"desktop"}});
    sockets.push(ws);
    await once(ws,"open");
    const ready = once(ws,"message");
    frame(ws,{type:"hello","version":1,"interactionVersion":1});
    assert.equal(JSON.parse((await ready)[0]).type,"ready");
    return ws;
  }
  const release = ()=>{Atomics.store(gate,0,2);Atomics.notify(gate,0)};
  try {
    const sender = await connect();
    sender.on("message",raw=>{
      const event=JSON.parse(raw);
      if (event.status==="accepted") {
        if (!receipts.has(event.commandId)) receipts.set(event.commandId,performance.now());
      }
      else if (event.type!=="heartbeat") errors.push(event.error ?? event.type);
    });
    for (const deliveries of subscribed) {
      const socket=await connect();
      let caught=0;
      socket.on("message",raw=>{
        const event=JSON.parse(raw);
        if(event.type==="caughtUp") caught++;
        if(event.type==="error") errors.push(event.error);
        if(event.type==="live" && event.operation.item.type==="userMessage") {
          const id=event.operation.item.text;
          deliveries.set(id,(deliveries.get(id) ?? 0)+1);
        }
      });
      for(let i=0;i<count;i++){
        frame(socket,{type:"subscribe",scope:"session",subscriptionId:"sub-"+i,sessionId:"session-"+i,live:true});
        await wait(()=>caught===i+1);
      }
    }
    for(let i=0;i<=count;i++){
      const requestedSessionId="logical-"+i;
      const {session,logical,preparedMessagePolicy}=await store.getSessionReferenceData(requestedSessionId,{prepareMessage:true});
      const reference={...logical.activeBinding,sessionId:session.id,logicalSessionId:requestedSessionId,requestedSessionId,
        metadata:{session,logicalRoute:logical},preparedMessagePolicy};
      refs.set(requestedSessionId,reference);
      refs.set(session.id,reference);
    }
    for (let index = 0; index < 2; index++) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/state/events?after=0`);
      assert.equal(response.status, 200);
      liveReaders.push(response.body.getReader());
    }
    const target = "logical-" + count;
    assert.equal((await readiness.warmForOpen(target)).ready, true);
    let lock, archive;
    if(blocked){
      Atomics.store(gate,0,4);
      lock=store.upsertProviderModelUsage({providerId:"unrelated", model:"other", account:{available:true}});
      await wait(()=>Atomics.load(gate,0)===1);
      archive = store.archiveSession("session-" + count);
      await assert.rejects(operation.admitReliableMessage(target, {text:"blocked"}, {type:"desktop"}, null, null, true),
        {code:"SESSION_NOT_AVAILABLE"});
      assert.equal(calls.has("blocked"), false);
      assert.equal(Atomics.load(gate,0),1);
      assert.deepEqual((await store.getProviderModelUsage("unrelated", "other")).account, {available:true});
    }
    Atomics.store(gate,1,0);
    Atomics.store(gate,2,0);
    const admissionCalls=new Map(), command=store.command.bind(store);
    store.command=(method,args,...rest)=>{
      if(method==="admitUserMessage"){
        const id=args[0].messageId;
        admissionCalls.set(id,(admissionCalls.get(id) ?? 0)+1);
      }
      return command(method,args,...rest);
    };
    const start=performance.now();
    const request=(i,letter)=>{
      const id=letter+i;
      const body={type:"command",operation:"send",commandId:id,sessionId:"logical-"+i,
        params:{clientMessageId:id,createdAt:now(),text:id}};
      sent.set(id,performance.now());
      frame(sender,body);
      return body;
    };
    for(let i=0;i<count;i++) request(i,"A");
    await wait(()=>receipts.size===count && calls.size===count);
    let replay;
    for(let i=0;i<count;i++) replay=request(i,"B");
    await wait(()=>receipts.size===2*count && subscribed.every(sub=>sub.size===count));
    for (const sub of subscribed) assert.ok([...sub.keys()].every(id => id.startsWith("A")));
    frame(sender,replay);
    assert.equal(calls.size,count);
    const end=i=>receiver.handleClaudeTurnSettledSafely({providerSessionId:"native-"+i,turnId:"A"+i,
      status:"completed",providerEventId:"ended-"+i});
    for(let i=0;i<count;i++){
      ends.set(i,performance.now());
      terminalJobs.push(end(i));
    }
    await wait(()=>calls.size===2*count && subscribed.every(sub=>sub.size===2*count));
    await Promise.all(liveReaders.map(async reader => {
      const decoder = new TextDecoder();
      let frames = "";
      while (!frames.includes('"turnId":"A0"')) {
        const { value, done } = await reader.read();
        assert.equal(done, false);
        frames += decoder.decode(value, { stream: true });
      }
      assert.match(frames, /event: session-terminal/);
      await reader.cancel();
    }));
    catchUp.resolve({ revision: 0, baseRevision: 0 });
    terminalJobs.push(end(0));
    await queue.tickAgentWorkQueue({forceDiscovery:false});
    if(blocked){
      await new Promise(resolve=>setTimeout(resolve,Math.max(0,5500-(performance.now()-start))));
      assert.equal(Atomics.load(gate,0),1);
    }
    const released=performance.now();
    release();
    await lock;
    if (archive) {
      assert.equal(Boolean((await archive).archived), true);
      await assert.rejects(operation.admitReliableMessage(target, {text:"still-blocked"}, {type:"desktop"}, null, null, true),
        {code:"SESSION_NOT_AVAILABLE"});
      assert.equal(calls.has("still-blocked"), false);
    }
    await Promise.all(terminalJobs);
    await receiver.close();
    await queue.flushLiveWrites();
    await queue.tickAgentWorkQueue({forceDiscovery:false});
    const db=new DatabaseSync(f.paths.dbPath,{readOnly:true});
    try{
      const groups=table=>Object.fromEntries(db.prepare("SELECT status, COUNT(*) AS n FROM "+table+" GROUP BY status").all().map(r=>[r.status,r.n]));
      const percentile=values=>{
        values.sort((a,b)=>a-b);
        return Object.fromEntries([50,95,99,100].map(p=>["p"+p,Number(values[Math.ceil(p*values.length/100)-1].toFixed(2))]));
      };
      const result={sessions:count,blocked,writerHeldMs:blocked?Math.round(released-start):0,
        endToProviderMs:percentile(Array.from(ends,([i,time])=>calls.get("B"+i)[0]-time)),
        providerCalls:[...calls.values()].reduce((sum,list)=>sum+list.length,0),
        admissionRetries:[...admissionCalls.values()].reduce((sum,n)=>sum+n-1,0),
        subscribers:subscribed.map(sub=>[...sub.values()].reduce((sum,n)=>sum+n,0)),
        senderAckMs:percentile(Array.from(sent,([id,time])=>receipts.get(id)-time)),
        tasks:groups("agent_operations"),deliveries:groups("message_deliveries"),
        linkedMessages:db.prepare(`SELECT COUNT(*) n FROM message_deliveries d
          JOIN agent_operations t ON t.operation_id=d.message_id AND t.target_turn_id=d.provider_turn_id AND t.session_id=d.session_id
          JOIN session_events e ON e.event_id='user-message:'||d.message_id AND e.session_id=d.session_id`).get().n,
        clientReceipts:db.prepare("SELECT COUNT(*) n FROM client_message_receipts").get().n,
        acknowledged:db.prepare("SELECT COUNT(*) n FROM message_deliveries WHERE provider_acknowledged_at IS NOT NULL").get().n,
        transactions:Atomics.load(gate,2),maxTransactionMs:Atomics.load(gate,1)/1000,totalMs:Math.round(performance.now()-start)};
      console.info("[session-pairs]",JSON.stringify(result));
      assert.deepEqual(errors,[]);
      assert.equal(result.providerCalls,2*count);
      assert.equal(admissionCalls.size,2*count);
      assert.equal(result.admissionRetries,0);
      assert.deepEqual(result.subscribers,[2*count,2*count]);
      assert.equal(result.linkedMessages,2*count);
      assert.equal(result.clientReceipts,2*count);
      assert.equal(result.acknowledged,2*count);
      assert.deepEqual(result.tasks,{completed:count,running:count});
      assert.deepEqual(result.deliveries,{completed:count,processing:count});
      assert(result.transactions>0 && result.maxTransactionMs<5000);
    }finally{db.close()}
  }finally{
    release();
    sockets.forEach(socket=>socket.terminate());
    await new Promise(resolve=>server.close(resolve));
  }
});

test("two store owners see each other's committed writes", async t => {
  const f = await fixture();
  t.after(f.close);
  const other = new AsyncCorptieStore(f.paths);
  await other.initialize();
  t.after(() => other.close());
  assert.equal(await f.store.getRuntimeState("review"), null);
  await other.setRuntimeState("review", "updated");
  assert.equal(await f.store.getRuntimeState("review"), "updated");
});

test("observed SQL dependencies preserve unrelated hot reads and expire changed usage", async t => {
  const f = await fixture();
  t.after(f.close);
  const calls = [];
  const reader = new AsyncCorptieStore({...f.paths, readConcurrency: 1, createWorker: data => {
    const worker = testWorkerAt(new URL("../src/store/storeDomainWorker.mjs", import.meta.url))(data);
    const post = worker.postMessage.bind(worker);
    worker.postMessage = message => {
      if (data.kind === "read" && message.type === "execute") calls.push(message.method);
      return post(message);
    };
    return worker;
  }});
  await reader.initialize();
  t.after(() => reader.close());
  await reader.getSession("session");
  assert.equal(await reader.getProviderModelUsage("fixture", null), null);
  calls.length = 0;
  await f.store.upsertProviderModelUsage({providerId:"fixture", account:{available:true}});
  assert.equal((await reader.getSession("session")).id, "session");
  assert.deepEqual((await reader.getProviderModelUsage("fixture", null)).account, {available:true});
  assert.deepEqual(calls, ["getProviderModelUsage"]);
});

for (const version of [37, 38]) test(`version ${version} upgrade hides only unattempted queued deliveries and preserves receipt evidence`, async t => {
  const f = await fixture({bindRole:true});
  t.after(f.close);
  for (const name of ["pending","attempted","failure","automation"]) {
    const input = f.input(name);
    if (name==="automation") input.source.automationId="automation:scheduled";
    await f.store.admitUserMessage(input);
  }
  const local = new CorptieStore(f.paths);
  await local.initialize({resolveDataPath:false,initializeRuntimeIndexes:false});
  try {
    local.db.run("UPDATE session_items SET queue_visibility=0 WHERE session_id='session'");
    local.db.run("UPDATE message_deliveries SET attempt_count=1 WHERE delivery_id='delivery:attempted'");
    local.db.run("UPDATE message_deliveries SET status='failed' WHERE delivery_id='delivery:failure'");
    local.db.run("DELETE FROM data_migrations WHERE migration_id='pending-user-messages-v1'");
    prepareLegacySchemaFixture(local.db);
    local.db.run(`PRAGMA user_version=${version}`);
    assert.equal(local.migrate(),true);
    assert.equal(local.migrate(),false);
    assert.deepEqual(local.selectAll("SELECT operation_id FROM pending_user_messages").map(row=>row.operation_id),["message:pending"]);
    assert.equal(local.selectOne("SELECT COUNT(*) n FROM session_items WHERE session_id='session'").n,4);
  } finally {await local.close();}
});

for (const onlyTerminal of [false, true]) test(`reopen restores a question, receipt, answer and terminal without model dispatch (terminal cache only: ${onlyTerminal})`, async t => {
  const f = await fixture({bindRole:true});
  t.after(f.close);
  const {store,reference} = f;
  const root = f.paths.dataRoot;
  const input = {...reliableInput(f,"offline"),createdAt:new Date().toISOString()};
  const {sessionId,messageId,deliveryId,createdAt} = input;
  const at = {dispatchStartedAt:createdAt};
  const turnId = "turn:A";
  const warnings = [];
  const options = {root,activeReference:()=>reference,warn:code=>warnings.push(code)};
  const offline = {dbPath:store.dbPath,command() {
    throw Object.assign(new Error("volume busy"), {code:"STORE_WRITE_NOT_COMMITTED"});
  }};
  const buffer = new ConversationPersistence(offline,options);
  const writing = buffer.commit(buffer.stage("admitUserMessage",[input,at],
    {...reference,item:{id:messageId,text:input.text,type:"userMessage",turnId}}));
  const rejection = assert.rejects(writing,{code:"STORE_CLOSED"});
  await new Promise(resolve=>setImmediate(resolve));
  buffer.stage("recordMessageDispatchReceipt",[{sessionId,deliveryId,reference,timestamp:createdAt,
    operation:{operationId:messageId,startedAt:createdAt},result:{delivery:"accepted",turnId}}]);
  const item = {id:"answer",type:"agentMessage",turnId,text:"reply",status:"completed",presentationRole:"final_answer"};
  // Force a millisecond tie. The answer's ID sorts before the question.
  if (!onlyTerminal) buffer.stageEvent({...dispatchEvent(f,"assistant.message.completed"),receivedAt:createdAt,
    itemId:item.id,payload:{item}},reference);
  buffer.stageEvent({...dispatchEvent(f,"turn.completed"),receivedAt:createdAt},reference).finalItems = [item];
  buffer.stage("projectLiveMessageEnd",[sessionId,messageId,reference.bindingId,turnId,"completed"]);
  const frames = [];
  const socket = Object.assign(new EventEmitter(),{readyState:WebSocket.OPEN,bufferedAmount:0});
  socket.send = text => frames.push(JSON.parse(text));
  const hub = new SessionSyncSocketServer({sessionAPI:{store:{
    conversationPersistence:buffer, readSessionSync:async()=>({canonicalId:sessionId,revision:"5"})}}});
  hub.attach(socket,{deviceId:"device"},()=>({deviceId:"device"}));
  try {
    socket.emit("message",'{"type":"hello","version":1,"interactionVersion":1}',false);
    socket.emit("message",JSON.stringify({type:"subscribe",scope:"session",sessionId:"logical",subscriptionId:"open",live:true,afterRevision:"5"}),false);
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(frames.filter(e=>e.type==="live").map(e=>e.operation.item?.text ?? e.operation.op),["offline","reply","turn.finish"]);
    assert.equal(frames.find(e=>e.type==="caughtUp").revision,"5");
  } finally {socket.emit("close");}
  await buffer.close();
  await rejection;
  assert.equal((await readdir(buffer.directory)).length,onlyTerminal ? 4 : 5);
  await new ConversationPersistence(store,options).restore();
  assert.deepEqual(warnings,[]);
  assert.deepEqual(await readdir(buffer.directory),[]);
  const {page}=await store.readSessionSync("logical",null,true);
  assert.deepEqual(page.items.filter(row=>["userMessage","agentMessage"].includes(row.type)).map(i=>i.text),["offline","reply"]);
  assert.equal((await store.getAgentTask(messageId)).status,"completed");
  assert.equal((await store.getMessageDelivery(deliveryId)).providerTurnId,turnId);
  assert.equal((await store.readReliableMessageIntent("device","offline")).receipt.messageId,messageId);
});

test("ordinary persistence leaves SQL, transactions and durable row changes unchanged for short and long turns", async t => {
  async function measure(enabled,length) {
    const counts = new Int32Array(new SharedArrayBuffer(8));
    const gate = new Int32Array(new SharedArrayBuffer(12));
    gate[0]=2;
    const f=await fixture({bindRole:true,sqlCounts:counts,writerGate:gate});
    try {
      const {store,reference}=f;
      if(enabled) store.conversationPersistence = new ConversationPersistence(store,{root:f.paths.dataRoot});
      const cost = {};
      const db=new DatabaseSync(f.paths.dbPath,{readOnly:true});
      try {
        const run=async (label,fn)=>{
          counts.fill(0); gate[2]=0;
          const result=await fn();
          cost[label]=[...counts,gate[2]];
          return result;
        };
        const write = (method,args) => enabled ? writeConversationFact(store,method,args) : store.command(method,args);
        const input={...reliableInput(f),createdAt:new Date().toISOString()};
        const {sessionId,deliveryId,createdAt}=input;
        const turnId="turn:A";
        await run("send",async()=>{
          const {task}=await write("admitUserMessage",[input,{dispatchStartedAt:createdAt}]);
          await write("recordMessageDispatchReceipt",[{sessionId,deliveryId,reference,result:{turnId,delivery:"accepted"},timestamp:createdAt}]);
          await write("settleRuntimeQueueDispatch",[task,{state:"started",turnId}]);
        });
        const item={id:"answer",turnId,type:"agentMessage",presentationRole:"final_answer",status:"completed",text:"文".repeat(length)};
        await run("reply",async()=>{
          await write("ingestProviderEvent",[{...dispatchEvent(f,"assistant.message.completed"),itemId:item.id,payload:{item}}]);
          const context = await store.readProviderIngressContext(reference.providerId,reference.providerSessionId,turnId);
          assert.deepEqual(context.completedFinalItemIds,[item.id]);
          await write("ingestProviderEvent",[dispatchEvent(f,"turn.completed")]);
        });
        await run("open",()=>store.readSessionSync("logical",null,true));
        cost.rows = ["agent_operations","session_events","session_items","message_deliveries","client_message_receipts","store_write_receipts"]
          .map(table=>db.prepare("SELECT count(*) AS n FROM "+table).get().n);
        if(enabled) await assert.rejects(readdir(store.conversationPersistence.directory),{code:"ENOENT"});
        return cost;
      } finally {db.close();}
    } finally {await f.close();}
  }
  for(const length of [6,65536]){
    const baseline=await measure(false,length), actual=await measure(true,length);
    t.diagnostic(JSON.stringify({length,baseline,actual}));
    assert.deepEqual(actual,baseline);
  }
});

test("a real SQLite write lock spills the uncommitted input and retries exactly once after release", {timeout:20000}, async t => {
  const f = await fixture({bindRole:true});
  t.after(f.close);
  const {store} = f;
  const writes = store.conversationPersistence = new ConversationPersistence(store,{root:f.paths.dataRoot});
  const input = {...reliableInput(f,"lock"),createdAt:new Date().toISOString()};
  const lock = new DatabaseSync(f.paths.dbPath);
  const command = store.command.bind(store);
  const attempts = [], blocked = Promise.withResolvers();
  store.command = async (method,args,options) => {
    attempts.push(options.requestId);
    try { return await command(method,args,options); }
    catch (error) { blocked.resolve(error); throw error; }
  };
  let saving;
  try {
    lock.exec("BEGIN IMMEDIATE");
    saving = writeConversationFact(store,"admitUserMessage",[input,{dispatchStartedAt:input.createdAt}]);
    const error = await Promise.race([blocked.promise, saving]);
    assert.ok(error.storageBusy || error.code === "STORE_WRITE_NOT_COMMITTED", error.code);
    await new Promise(resolve=>setImmediate(resolve));
    await writes.saving;
    assert.equal((await readdir(writes.directory)).length,1);
    assert.equal(lock.prepare("SELECT count(*) AS n FROM session_items WHERE id=?").get(input.messageId).n,0);
    lock.exec("ROLLBACK");
  } finally { lock.close(); }
  assert.equal((await saving).task.operationId,input.messageId);
  assert.equal(attempts.length,2);
  assert.equal(attempts[0],attempts[1]);
  assert.deepEqual(await readdir(writes.directory),[]);
});

for (const restart of [false,true]) test(`a full writer outage allows a second live turn and later saves both pairs once in order (restart: ${restart})`, {timeout:15000}, async t => {
  const f = await fixture({bindRole:true});
  t.after(f.close);
  const {store} = f;
  const {session,logical} = await store.getSessionReferenceData("logical");
  const reference = {...f.reference,metadata:{session,logicalRoute:logical}};
  let offline = true, probes = 0;
  const command = store.command.bind(store);
  store.command = (method,...args) => {
    if (!offline) return command(method,...args);
    probes++;
    throw Object.assign(new Error("no writer"),{code:"STORE_WORKER_UNAVAILABLE",outcome:"not_submitted"});
  };
  const writes = store.conversationPersistence = new ConversationPersistence(store,{
    root:f.paths.dataRoot,activeReference:()=>reference
  });
  const calls = [], emitted = [], savedEvents = [], pending = [];
  const operation = createSessionMessageOperation({store,requireSessionReference:()=>reference,emitEvent(){},
    now:()=>new Date().toISOString(),providerTurnResponseWatchdog:{watch(){}},
    sessionApplicationService:{sendMessage: async (_id,message)=>{
      calls.push(message.text);
      return {turnId:"turn:"+message.text,delivery:"accepted"};
    }}});
  const queue = createRuntimeAgentWorkQueue({store,sendUnifiedSessionMessage:operation.sendUnifiedSessionMessage,
    publishLiveTerminal:(_ref,event)=>emitted.push(event.turnId)});
  const ingestion = new AsyncProviderEventIngestionService({store,liveAdmissionForEvent:queue.liveAdmissionForEvent});
  const send = async name => {
    const input = {...f.input(name),createdAt:new Date().toISOString()};
    Object.assign(input.source,{deliveryId:input.deliveryId,messageId:input.messageId});
    const receipt = await queue.admitActiveUserMessage(input,reference,()=>{},false,null,{busy:false},
      ()=>({id:input.messageId,type:"userMessage",text:name}));
    pending.push(receipt.projection);
    assert.equal(receipt.memoryAccepted,true);
  };
  const answer = name => {
    const turnId="turn:"+name;
    const item = {id:"answer:"+name,turnId,type:"agentMessage",status:"completed",text:"reply "+name,presentationRole:"final_answer"};
    const body={...dispatchEvent(f,"assistant.message.completed",turnId),itemId:item.id,payload:{item}};
    const terminal=dispatchEvent(f,"turn.completed",turnId);
    const first=writes.stageEvent(body,reference), last=writes.stageEvent(terminal,reference);
    queue.receiveLiveProviderEvent(reference.providerId,reference.providerSessionId,()=>terminal);
    savedEvents.push(ingestion.ingest(body,first).then(()=>ingestion.ingest(terminal,last)));
  };
  await send("A");
  await new Promise(resolve=>setImmediate(resolve));
  await send("B");
  answer("A");
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,["A","B"]);
  answer("B");
  assert.deepEqual(emitted,["turn:A","turn:B"]);
  assert.equal(probes,1);
  await writes.saving;
  assert.equal((await readdir(writes.directory)).length,writes.pending.size);
  assert.deepEqual(writes.live(session.id).map(v=>v.item?.text??v.event.payload.item?.text).filter(Boolean),
    ["A","reply A","B","reply B"]);
  const waiting = [...pending,...savedEvents,queue.flushLiveWrites()];
  if (restart) {
    const shutdown = Promise.allSettled(waiting);
    await writes.close();
    await shutdown;
    offline = false;
    const recovered = store.conversationPersistence = new ConversationPersistence(store, {
      root:f.paths.dataRoot, warn:code=>assert.fail(code)
    });
    await recovered.restore();
  } else {
    offline = false;
    await Promise.all(waiting);
    assert.equal(writes.pending.size,0);
  }
  assert.deepEqual(await readdir(writes.directory),[]);
  const {page}=await store.readSessionSync("logical",null,true);
  assert.deepEqual(page.items.filter(i=>["userMessage","agentMessage"].includes(i.type)).map(i=>i.text),["A","reply A","B","reply B"]);
  assert.deepEqual(calls,["A","B"]);
});

test("interactive final card saves without timeline writes and admits one durable summary", {timeout:30000}, async t => {
  const f = await fixture({interactive:true,bindRole:true});
  t.after(f.close);
  const {store} = f;
  const initial = await store.readSessionSync("logical",null,true);
  const item = initial.page.items.find(row=>row.id==="plan");
  assert.equal(item.text,"今日训练");
  const card = {messageId:item.id,definitionKey:item.interaction.definitionKey};
  const {session,logical} = await store.getSessionReferenceData("logical");
  const reference = {...f.reference,metadata:{session,logicalRoute:logical}};
  const queued = [];
  const operation = createSessionMessageOperation({store,requireSessionReference:()=>reference,
    sessionBindingReadinessProbe:{activeReference:()=>reference,dispatchGuard:()=>()=>{},verify:()=>({ready:true})},
    sessionApplicationService:{}, agentProviderRegistry:{supports:()=>true},
    collaborationCore:{getAgentForSession:()=>({agentId:session.agentId})},
    admitActiveUserMessage:()=>assert.fail("no memory admission for records"),
    readDeviceMessageGrant:()=>1,emitEvent(){},registerRuntimeQueuedWork(){},publishProviderEventOutbox(){},
    scheduleAgentWorkDrain:(_session,_trace,id)=>queued.push(id),now:()=>new Date().toISOString()});
  const api = new ClientSessionAPI({store,messageStore:store,admitReliableMessage:operation.admitReliableMessage,
    readSession:id=>store.getSessionReferenceData(id),captureActiveMessageBinding:operation.captureActiveMessageBinding});
  const server = new SessionSyncSocketServer({sessionAPI:api,resourceWritesAllowed:true});
  const identity = {deviceId:"paired",pairedDevice:true,serverId:"test"};
  const socket = Object.assign(new EventEmitter(),{readyState:WebSocket.OPEN,bufferedAmount:0});
  socket.send = body=>socket.emit("frame",JSON.parse(body));
  server.attach(socket,identity,()=>identity);
  t.after(()=>socket.emit("close"));
  const address = {sessionId:"logical",subscriptionId:"card-sub"};
  async function exchange(frame, type) {
    const response = new Promise(resolve=>{
      const handle = value=>{
        if (value.type === type || value.type === "error") { socket.off("frame",handle); resolve(value); }
      };
      socket.on("frame",handle);
    });
    socket.emit("message",JSON.stringify(frame),false);
    return response;
  }
  assert.equal((await exchange({type:"hello",version:1,interactionVersion:1},"ready")).interactionVersion,1);
  assert.equal((await exchange({type:"subscribe",...address,scope:"session",messageQueue:true},"caughtUp")).type,"caughtUp");
  const read = () => exchange({type:"interaction.read",...address,requestId:"read",cards:[card]},"interaction.state");
  const save = (value,expectedRevision="0") => exchange({type:"interaction.save",...address,requestId:"save",
    card:{...card,expectedRevision,values:{items:{i0:value}}}},"interaction.state");
  const opened = await read();
  assert.equal(opened.states?.[0].revision,"0",JSON.stringify(opened));
  const saved = await save(1);
  assert.equal(saved.states?.[0].revision,"1",JSON.stringify(saved));
  assert.equal((await save(1)).states[0].revision,"1");
  assert.equal((await save(2)).error.code,"REVISION_CONFLICT");
  assert.equal((await store.readSessionSync("session",null)).revision,initial.revision);
  assert.deepEqual(queued,[]);
  const intent = {type:"command",operation:"send",sessionId:"logical",commandId:"record-command-one",
    params:{clientMessageId:"record-client-one",createdAt:new Date().toISOString(),
      interaction:{...card,expectedRevision:"1",values:{items:{i0:2,i1:0}}}}};
  assert.equal((await exchange({...intent,params:{...intent.params,text:"确认"}},"receipt")).status,"rejected");
  const accepted = await exchange(intent,"receipt");
  assert.equal(accepted.status,"accepted",JSON.stringify(accepted));
  const stored = (await read()).states[0];
  assert.equal(stored.revision,"2");
  assert.equal(stored.submittedMessageId,accepted.messageId);
  assert.deepEqual(stored.values.items,{i0:2,i1:0});
  const task = await store.getAgentTask(accepted.messageId);
  assert.match(task.text,/已完成 2\/6 组/);
  assert.equal(task.source.interactionOrigin,"plan");
  assert.equal((await exchange(intent,"receipt")).messageId,accepted.messageId);
  assert.equal((await exchange({...intent,commandId:"other-command"},"receipt")).status,"rejected");
  assert.equal((await save(2,"2")).error.code,"ALREADY_SUBMITTED");
  assert.deepEqual(queued,[accepted.messageId]);
  const hidden = new Promise(resolve=>{
    const observe = frame=>{
      if (frame.type === "interaction.updated" && frame.state.revision === "3") {
        socket.off("frame",observe);
        resolve(frame.state);
      }
    };
    socket.on("frame",observe);
  });
  await store.withdrawUnreceivedUserMessage("session",accepted.messageId);
  server.wake(["session"]);
  assert.deepEqual((await hidden).values.items,{});
  assert.equal((await read()).states[0].submittedMessageId,accepted.messageId);
  assert.equal((await save(2,"3")).error.code,"ALREADY_SUBMITTED");
  await assert.rejects(api.interactionTarget({deviceId:"unpaired"},"logical",()=>({deviceId:"unpaired"})),{code:"ACCESS_DENIED"});
});

test("interactive record lock is rolled back when message creation fails",async t=>{
  const f = await fixture({interactive:true});
  t.after(f.close);
  const {store} = f;
  const item = (await store.readSessionSync("session",null)).page.items.find(i=>i.id==="plan");
  const address = {messageId:item.id,definitionKey:item.interaction.definitionKey};
  const record = await store.prepareInteractionSubmission("session",{...address,expectedRevision:"0",values:{items:{i0:2}}});
  const existing = f.input("conflict");
  await store.admitUserMessage(existing);
  const other = {...f.input("other"),text:record.text,content:{text:record.text,images:[]},interactionSubmission:record.card,
    source:{type:"remote-client",interactionOrigin:"plan",clientReceipt:{deviceId:"bad",requestId:"bad",payloadHash:"test",acceptedAt:null,expiresAt:null}}};
  await assert.rejects(store.admitUserMessage(other));
  assert.equal((await store.readMessageInteractions("session",[address]))[0].revision,"0");
  assert.equal(await store.getMessageDelivery(other.deliveryId),null);
});
