import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CorptieStore } from "../src/store/corptieStore.mjs";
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
    if (options.claimedMessage) {
      const id = options.claimedMessage;
      seed.createUserMessageDelivery({ deliveryId: `delivery:${id}`, messageId: `message:${id}`, sessionId: "session", binding: route.activeBinding,
        agentId: "agent", text: id, content: { text: id, images: [] }, source: { type: "desktop", messageContent: { text: id, images: [] } } });
      seed.claimAgentTask(`message:${id}`);
    }
    if (options.recovery) seed.db.run("UPDATE logical_sessions SET transition_state='sessionRecovery' WHERE logical_session_id='logical'");
    if (options.legacyCommandSchema) seed.db.run(`CREATE TABLE client_command_receipts (
      device_id TEXT NOT NULL, request_id TEXT NOT NULL, session_id TEXT NOT NULL,
      kind TEXT NOT NULL, payload_hash TEXT NOT NULL, status TEXT NOT NULL,
      error_code TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(device_id, request_id))`);
    await seed.close();
    store = new AsyncCorptieStore({ ...paths, readConcurrency: 1, startupTimeoutMs: 10000,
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

function reliableInput(f, requestId = "request-one", images = []) {
  const messageId = `client:${createHash("sha256").update(`device:${requestId}`).digest("hex")}`;
  return { ...f.input(requestId), messageId, deliveryId: `delivery:${messageId}`,
    content: { text: requestId, images }, source: { type: "remote-client", messageId,
      clientReceipt: { deviceId: "device", requestId, payloadHash: `fingerprint:${requestId}`,
        acceptedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400000).toISOString() } } };
}

const claim = (f, input, reference = f.reference) => f.store.beginMessageDispatch({ sessionId: input.sessionId,
  deliveryId: input.deliveryId, reference, startedAt: new Date().toISOString() });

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
    await assert.rejects(f.store.admitUserMessage(f.input("ordinary-during-recovery")), { code: "STALE_WORKSPACE_ROUTE" });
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
  test(`lost committed ${method} acknowledgement never repeats Provider submission or compensates blindly`, async () => {
    const f = await fixture({ claimedMessage: method, fault: { method, delayMs: 800 } });
    let sends = 0, monitors = 0;
    try {
      const input = f.input(method); await f.store.admitUserMessage(input);
      const reference = { ...f.reference, metadata: { session: await f.store.getSession("session") } };
      const operation = createSessionMessageOperation({ store: f.store, requireSessionReference: async () => reference,
        sessionApplicationService: { sendMessage: async () => { sends++; return { turnId: "turn", delivery: "accepted" }; } },
        sessionBindingReadinessProbe: { verify: async () => ({ ready: true }), invalidateBinding: () => assert.fail("database failure is not Provider failure") },
        providerTurnResponseWatchdog: { watch: () => monitors++ }, emitEvent: () => {}, now: () => new Date().toISOString() });
      await assert.rejects(operation.sendUnifiedSessionMessage("session", input.text, { deliveryId: input.deliveryId },
        { fromAgentWorkQueue: true }), { code: "STORE_WRITE_OUTCOME_UNKNOWN", outcome: "unknown" });
      assert.equal(sends, method === "beginMessageDispatch" ? 0 : 1);
      assert.equal(monitors, 0);
      const delivery = await f.store.getMessageDelivery(input.deliveryId);
      assert.equal(delivery.status, method === "beginMessageDispatch" ? "dispatching" : "processing");
      assert.equal(delivery.attemptCount, 1);
      const work = await f.store.getAgentTask(input.messageId);
      assert.equal(work.status, "running");
      assert.equal(work.targetTurnId, method === "recordMessageDispatchReceipt" ? "turn" : null);
      await assert.rejects(operation.sendUnifiedSessionMessage("session", input.text, { deliveryId: input.deliveryId },
        { fromAgentWorkQueue: true }), error => ["DELIVERY_UNKNOWN", "SESSION_BUSY"].includes(error.code));
      assert.equal(sends, method === "beginMessageDispatch" ? 0 : 1);
    } finally { await f.close(); }
  });
}
