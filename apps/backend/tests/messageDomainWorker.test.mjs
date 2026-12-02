import { createServer } from "node:http";
import { once } from "node:events";
import { WebSocket } from "ws";
import { ClientDeviceGateway } from "../src/application/clientDeviceGateway.mjs";
import { sessionSyncRequestId } from "../src/application/sessionSyncSocket.mjs";
import { ClientSessionAPI } from "../src/application/clientSessionAPI.mjs";
import { SessionApplicationService } from "../src/agent-provider/sessionApplicationService.mjs";
import { createRuntimeAgentWorkQueue } from "../src/runtime/runtimeAgentWorkQueue.mjs";
import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CollaborationCore } from "../src/collaboration/collaborationCore.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ProviderEventProjector } from "../src/application/providerEventProjector.mjs";
import { recoverStartupExecutionOffMainThread } from "../src/store/startupExecutionRecoveryRunner.mjs";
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
    seed.createAgent({ id: "agent", name: "Agent", role: "independentContributor" });
    seed.upsertSession({ id: "session", title: "Messages", agentId: "agent", agent: "Agent", provider: "provider:test", status: "complete" });
    const route = seed.createLogicalSessionRoute({ logicalSessionId: "logical", legacySessionId: "session", bindingId: "binding",
      providerThreadId: "native", providerId: "provider:test", providerSessionId: "native", boundCwd: directory });
    if (options.bindRole) new CollaborationCore(seed).bindSession({ agentId: "agent", sessionId: "session" });
    if (options.claimedMessage) {
      const id = options.claimedMessage;
      seed.createUserMessageDelivery({ deliveryId: `delivery:${id}`, messageId: `message:${id}`, sessionId: "session", binding: route.activeBinding,
        agentId: "agent", text: id, content: { text: id, images: [] }, source: { type: "desktop", messageContent: { text: id, images: [] } } });
      seed.claimAgentTask(`message:${id}`);
    }
    if (options.missingReceipt) {
      seed.db.run("UPDATE agent_operations SET execution_evidence_json=? WHERE task_id=?",
        [JSON.stringify({ restartRecovery: { state: "awaiting_provider_receipt" } }), "message:old"]);
      seed.updateMessageDelivery("delivery:old", { status: "failed", attemptCount: 1, lastError: "PROVIDER_RECEIPT_MISSING" });
    }
    if (options.recovery) seed.db.run("UPDATE logical_sessions SET transition_state='sessionRecovery' WHERE logical_session_id='logical'");
    if (options.legacyCommandSchema) seed.db.run(`CREATE TABLE client_command_receipts (
      device_id TEXT NOT NULL, request_id TEXT NOT NULL, session_id TEXT NOT NULL,
      kind TEXT NOT NULL, payload_hash TEXT NOT NULL, status TEXT NOT NULL,
      error_code TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(device_id, request_id))`);
    await seed.close();
    store = new AsyncCorptieStore({ ...paths, readConcurrency: 1, startupTimeoutMs: 10000,
      ...(options.writerGate ? { createWorker: workerData => testWorkerAt(
        new URL("./fixtures/messageDomainDelayedAcknowledgementWorker.mjs", import.meta.url)
      )({ ...workerData, writerGate: options.writerGate }) } : {}),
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
    const command = { sessionId: "session", taskId: "message:old" };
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

for (const rollback of [false, true]) test(`Session Sync sends once before its suspended SQLite transaction ${rollback ? "rolls back" : "commits"}`, { timeout: 15000 }, async t => {
  const writerGate = new Int32Array(new SharedArrayBuffer(4));
  const f = await fixture({ bindRole: true, writerGate });
  t.after(f.close);
  const audit = Promise.withResolvers(), started = Promise.withResolvers(), settled = Promise.withResolvers();
  const { session, logical, preparedMessagePolicy } = await f.store.getSessionReferenceData("logical", { prepareMessage: true });
  const reference = { ...f.reference, requestedSessionId: "logical", preparedMessagePolicy, metadata: { session, logicalRoute: logical } };
  let sends = 0, audits = 0, routeReads = 0, authorizationReads = 0;
  const store = new Proxy({}, { get(overrides, key) {
    if (Object.hasOwn(overrides, key)) return overrides[key];
    const value = f.store[key];
    return typeof value === "function" ? value.bind(f.store) : value;
  } });
  store.stageActiveMessageAudits = async () => { audits++; await audit.promise; };
  store.beginMessageDispatch = () => assert.fail("the admission transaction already owns this dispatch");
  store.readRuntimeQueueSnapshot = () => assert.fail("active admission must not rediscover the queue");
  store.settleRuntimeQueueDispatch = async (...args) => {
    const result = await f.store.settleRuntimeQueueDispatch(...args);
    settled.resolve(result);
    return result;
  };
  const registry = {
    supports: () => true,
    invoke(_provider, _capability, target, message, context) {
      context.assertDispatchCurrent();
      sends++;
      started.resolve({ target, message, evidence: context.directUserIntentContext });
      return { turnId: "native-turn", delivery: "accepted" };
    }
  };
  const service = new SessionApplicationService({ registry, resolveSessionReference: () => { routeReads++; return reference; },
    resolveExecutionPolicy: () => assert.fail("prepared policy is already bound to this Session"),
    assertMessageDispatchAllowed: (ref, context, policy) => {
      authorizationReads++;
      assert.deepEqual(policy, preparedMessagePolicy);
      return store.assertSessionMessageDispatchAllowed(f.reference, { kind: "user", source: context.source }, policy);
    },
    resolveMessageContext: (_reference, context) => {
      context.dispatchAuditRecords.push({ scope: { sessionId: session.id, agentId: session.agentId } });
      return null;
    }
  });
  const readiness = { activeReference: () => reference, dispatchGuard: () => () => {}, verify: () => ({ ready: true }) };
  const queue = createRuntimeAgentWorkQueue({ store, sendUnifiedSessionMessage: (...args) => operation.sendUnifiedSessionMessage(...args) });
  const operation = createSessionMessageOperation({ store, requireSessionReference: () => reference,
    sessionBindingReadinessProbe: readiness, agentProviderRegistry: registry, sessionApplicationService: service,
    collaborationCore: { getAgentForSession: () => assert.fail("role is verified in the reservation") },
    admitActiveUserMessage: queue.admitActiveUserMessage, readDeviceMessageGrant: () => 1,
    providerTurnResponseWatchdog: { watch() {} }, emitEvent() {}, now: () => new Date().toISOString()
  });
  const sessionAPI = new ClientSessionAPI({ store, messageStore: store, admitReliableMessage: operation.admitReliableMessage,
    captureActiveMessageBinding: operation.captureActiveMessageBinding });
  const token = "a".repeat(43);
  const gateway = new ClientDeviceGateway({ state: { serverId: "test" }, checkAdmin: value => value === token }, { sessionAPI });
  const server = createServer();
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
    assert.equal((await exchange({ type: "hello", version: 1 })).type, "ready");
    const command = { type: "command", operation: "send", commandId: "direct-test", sessionId: "logical",
      params: { clientMessageId: "local", createdAt: new Date().toISOString(), text: "hello" } };
    const pendingReceipt = exchange(command);
    const { target, message, evidence } = await started.promise;
    assert.equal(Atomics.load(writerGate, 0), 1);
    assert.equal(routeReads, 1, "only the final scope check needs a fresh route");
    assert.equal(authorizationReads, 1);
    assert.equal(await f.store.getRunningAgentTaskForSession("session"), null);
    Atomics.store(writerGate, 0, rollback ? 3 : 2);
    Atomics.notify(writerGate, 0);
    const receipt = await pendingReceipt;
    assert.equal(target.providerSessionId, reference.providerSessionId);
    assert.equal(message.text, "hello");
    assert.match(evidence.prompt, /logical_session_id="logical"/);
    assert.equal(audits, 1);
    if (rollback) {
      assert.equal(receipt.error?.code, "COMMAND_OUTCOME_UNCERTAIN");
      assert.equal((await exchange(command)).error?.code, "COMMAND_OUTCOME_UNCERTAIN");
      assert.equal(sends, 1);
      assert.equal(await f.store.getRunningAgentTaskForSession("session"), null);
      return;
    }
    assert.equal(receipt.status, "accepted", JSON.stringify(receipt));
    assert.equal((await exchange(command)).messageId, receipt.messageId);
    const recovered = await sessionAPI.receipt({ deviceId: "desktop-session-sync" }, sessionSyncRequestId(command.commandId), true);
    assert.equal(recovered.sessionId, command.sessionId);
    assert.equal(recovered.messageId, receipt.messageId);
    assert.equal(sends, 1);
    audit.resolve();
    assert.equal((await settled.promise).targetTurnId, "native-turn");
  } finally {
    Atomics.store(writerGate, 0, 2);
    Atomics.notify(writerGate, 0);
    audit.resolve();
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
  assert.equal(snapshot.running.taskId, input.messageId);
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
    const scheduled = { ...f.input("scheduled-during-recovery"), source: {type:"scheduled_session_task", scheduledTaskId:"schedule"} };
    await assert.rejects(f.store.admitUserMessage(scheduled), { code: "STALE_WORKSPACE_ROUTE" });
  } finally { await f.close(); }
});

test("one writer serializes concurrent dispatch claims for a Session before Provider events arrive", async () => {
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
    await f.store.cancelQueuedUserMessage({ sessionId: input.sessionId, taskId: input.messageId });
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
