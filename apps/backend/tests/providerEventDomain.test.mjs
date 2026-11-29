import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createProductEventPublisher } from "../src/application/productEventPublisher.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AsyncCorptieStore } from "../src/store/asyncCorptieStore.mjs";
import { createProviderEventDomain } from "../src/store/providerEventDomain.mjs";
import { createProviderTerminalDomain } from "../src/store/providerTerminalDomain.mjs";
import { createSessionInteractionDomain } from "../src/store/sessionInteractionDomain.mjs";

function fixtureAction(paths, action) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./fixtures/providerEventFixtureWorker.mjs", import.meta.url), { workerData: { paths, action } });
    let result;
    worker.once("message", message => { result = message; });
    worker.once("error", reject);
    worker.once("exit", code => {
      if (code || result?.error || !result) reject(new Error(result?.error ?? `Fixture exited ${code}`));
      else resolve(result.value);
    });
  });
}
async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "corptie-provider-domain-"));
  const paths = { dbPath: join(directory, "state.sqlite"), configPath: join(directory, "config.json"), dataRoot: directory };
  const stores = [];
  t.after(async () => { await Promise.all(stores.map(store => store.close())); await rm(directory, { recursive: true, force: true }); });
  const seeded = await fixtureAction(paths, "seed");
  const open = async (extra = {}) => {
    const store = new AsyncCorptieStore({ ...paths, readConcurrency: 1, startupTimeoutMs: 15000, ...extra });
    stores.push(store); await store.initialize(); return store;
  };
  return { ...seeded, paths, open, store: await open(options) };
}
const event = (type, providerEventId = type) => ({ schemaVersion: 1, providerId: "test-provider", providerSessionId: "native:one",
  bindingId: "binding:one", logicalSessionId: "logical:one", routingVersion: 1, providerEventId, providerSequence: null,
  turnId: "turn:one", type, occurredAt: "2026-11-21T00:00:00Z", receivedAt: "2026-11-21T00:00:00Z", payload: {} });

test("Provider domain factories cannot touch synchronous Store from the event loop", () => {
  const forbidden = new Proxy({}, { get() { assert.fail("main-thread Store access"); } });
  for (const create of [createProviderEventDomain, createProviderTerminalDomain]) assert.throws(() => create(forbidden, {}), /database Worker/);
  assert.throws(() => createSessionInteractionDomain(forbidden), /database Worker/);
});

test("Provider inbox, Turn, message, work, Task and durable terminal wake share one commit", { timeout: 40000 }, async t => {
  const { store, paths, binding } = await fixture(t);
  await store.ingestProviderEvent(event("turn.started"));
  for (const id of ["logical:one", "session:one"]) {
    const target = await store.readSessionInterruptTarget(id);
    assert.equal(target.turnId, "turn:one");
    assert.equal(target.providerSessionId, "native:one");
    assert.equal(target.bindingId, "binding:one");
  }
  const result = await store.ingestProviderEvent(event("turn.completed", "terminal:one"));
  assert.equal(result.status, "applied");
  const snapshot = await fixtureAction(paths, "snapshot");
  assert.equal(snapshot.inbox.status, "applied");
  assert.equal(snapshot.turn.execution_status, "completed");
  assert.equal(snapshot.work.status, "completed");
  assert.equal(snapshot.task.execution_status, "completed");
  assert.notEqual(snapshot.task.lifecycle_state, "done", "Turn completion is never Task acceptance");
  assert.equal(snapshot.effects.length, 1);
  assert.ok(snapshot.product.some(row => row.event_type === "AgentWorkCompleted"));
  assert.equal((await store.getMessageDelivery("delivery:one")).status, "completed");
  assert.equal((await store.ingestProviderEvent(event("turn.completed", "terminal:one"))).status, "duplicate");
  const effect = (await store.readPendingProviderTerminalEffects())[0];
  const claimed = await store.claimProviderTerminalEffect(effect.effectId);
  assert.equal(claimed.mayContinue, true);
  assert.equal(await store.claimProviderTerminalEffect(effect.effectId), null);
  await store.settleProviderTerminalEffect(effect.effectId, { claimId: claimed.claimId, outcome: "completed" });
  await store.ingestProviderEvent(event("turn.completed", "another-native-end"));
  assert.deepEqual(await store.readPendingProviderTerminalEffects(), []);
  assert.equal((await fixtureAction(paths, "snapshot")).effects.length, 1, "ACK receipt prevents recreated terminal effects");
  const stale = await store.ingestProviderObservation({ entry: { ...binding, turnId: "turn:one" },
    event: event("turn.failed", "late-watchdog") });
  assert.equal(stale.status, "stale");
});

test("a terminal outbox failure rolls back every terminal projection", { timeout: 40000 }, async t => {
  const { store, paths } = await fixture(t);
  await store.ingestProviderEvent(event("turn.started"));
  await fixtureAction(paths, "rejectTerminal");
  await assert.rejects(store.ingestProviderEvent(event("turn.completed", "terminal:one")), /terminal outbox fault/);
  const snapshot = await fixtureAction(paths, "snapshot");
  assert.equal(snapshot.inbox, null);
  assert.equal(snapshot.turn.execution_status, "running");
  assert.equal(snapshot.work.status, "running");
  assert.equal(snapshot.effects.length, 0);
  assert.equal(snapshot.product.some(row => row.event_type === "AgentWorkCompleted"), false);
});

test("durable user-input claims reject duplicates and preserve answers across a restart", { timeout: 40000 }, async t => {
  const { store, open } = await fixture(t);
  const userInput = { schemaVersion: 1, canCancel: true, isBlocking: true, questions: [
    { id: "choice", question: "Choose", isOther: false, isSecret: false, options: [{ label: "A", description: "One" }] }
  ] };
  await store.upsertTimelineItemProjection("session:one", { id: "input:one", turnId: "turn:one", bindingId: "binding:one",
    type: "userInput", status: "pending", userInput, rawMetadataJSON: JSON.stringify({ userInput }) });
  const input = { itemId: "input:one", answers: { choice: ["A"] } };
  const claim = await store.claimSessionUserInput({ sessionId: "session:one", bindingId: "binding:one", input, expectedStatus: "pending" });
  await store.ingestProviderEvent({ ...event("turn.cancelled", "interrupt-before-answer"), payload: { items: [
    { id: input.itemId, turnId: "turn:one", type: "userInput", status: "pending", rawMetadataJSON: JSON.stringify({ userInput }) }
  ] } });
  const afterInterrupt = await store.getSessionItem("session:one", input.itemId);
  assert.equal(afterInterrupt.turnStatus, "cancelled");
  assert.equal(JSON.parse(afterInterrupt.rawMetadataJSON).userInputDispatch.claimId, claim.claimId);
  await store.close();
  const reopened = await open();
  await assert.rejects(reopened.claimSessionUserInput({ sessionId: "session:one", bindingId: "binding:one", input, expectedStatus: "dispatching" }),
    { code: "USER_INPUT_NOT_PENDING" });
  await assert.rejects(reopened.settleSessionUserInput({ sessionId: "session:one", bindingId: "binding:one", itemId: input.itemId,
    claimId: "not-the-owner", status: "submitted", answers: input.answers }), { code: "USER_INPUT_CLAIM_CHANGED" });
  await reopened.settleSessionUserInput({ sessionId: "session:one", bindingId: "binding:one", itemId: input.itemId,
    claimId: claim.claimId, status: "submitted", answers: input.answers });
  const submitted = await reopened.getSessionItem("session:one", input.itemId);
  assert.equal(submitted.status, "submitted");
  assert.deepEqual(JSON.parse(submitted.rawMetadataJSON).userInput.submittedAnswers, input.answers);
});

test("Session Task reads and revisions reject stale execution identities in the database Worker", { timeout: 40000 }, async t => {
  const { store } = await fixture(t);
  const scope = { sessionId: "session:one", logicalSessionId: "logical:one", bindingId: "binding:one", routingVersion: 1 };
  assert.equal((await store.readBoundTaskForActor("agent:events", scope)).task.id, "task:one");
  await assert.rejects(store.readBoundTaskForActor("agent:other", scope), { code: "SESSION_ACTOR_MISMATCH" });
  await assert.rejects(store.readBoundTaskForActor("agent:events", { ...scope, bindingId: "replaced" }), { code: "SESSION_BINDING_CHANGED" });
  await assert.rejects(store.reviseBoundTaskForActor("agent:events", { sourceMessageId: "user:one", title: "Stale write" },
    { ...scope, routingVersion: 99 }), { code: "SESSION_BINDING_CHANGED" });
  assert.equal((await store.getTask("task:one")).title, "Execution");
});

test("read-only discussion claims and terminal wakes commit atomically and survive restart", { timeout: 40000 }, async t => {
  const { store, open, chat } = await fixture(t);
  assert.equal(await store.readWorkChatReadOnlyRequirement(chat), true);
  const first = await store.beginWorkChatReadOnlyTurn({ reference: chat, turnId: "readonly:one" });
  await assert.rejects(store.beginWorkChatReadOnlyTurn({ reference: chat, turnId: "readonly:other" }), { code: "SESSION_BUSY" });
  await store.close();
  const reopened = await open();
  await assert.rejects(reopened.finishWorkChatReadOnlyTurn({ reference: chat, turnId: "readonly:one", claimId: "stale",
    status: "completed", text: "not authorized" }), { code: "WORK_CHAT_CLAIM_CHANGED" });
  const result = await reopened.finishWorkChatReadOnlyTurn({ reference: chat, turnId: "readonly:one", claimId: first.claimId,
    status: "completed", text: "Confirmed discussion" });
  assert.equal(result.session.status, "complete");
  assert.equal((await reopened.readPendingProviderTerminalEffects()).length, 1);
  assert.equal((await reopened.beginWorkChatReadOnlyTurn({ reference: chat, turnId: "readonly:one" })).replay, true);
});

test("lost commit acknowledgement recovers exact receipt without replaying Provider actions", { timeout: 40000 }, async t => {
  const { store, paths, open } = await fixture(t, { createWorker: testWorkerAt(new URL("./fixtures/providerEventCrashWorker.mjs", import.meta.url)) });
  await assert.rejects(store.ingestProviderEvent(event("turn.completed", "terminal:one")),
    { code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true });
  await store.close();
  const recovered = await open();
  assert.equal((await recovered.readProviderEventReceipt("test-provider", "native:one", "terminal:one")).status, "applied");
  const effects = await recovered.readPendingProviderTerminalEffects();
  assert.equal(effects.length, 1);
  const claimed = await recovered.claimProviderTerminalEffect(effects[0].effectId);
  await recovered.recoverProviderTerminalEffects();
  assert.deepEqual(await recovered.readPendingProviderTerminalEffects(), []);
  const row = (await fixtureAction(paths, "snapshot")).effects[0];
  assert.equal(row.status, "failed");
  assert.equal(JSON.parse(row.payload_json).phase, "unknown");
  await assert.rejects(recovered.settleProviderTerminalEffect(effects[0].effectId,
    { claimId: claimed.claimId, outcome: "completed" }), { code: "PROVIDER_TERMINAL_CLAIM_CHANGED" });
});

test('runtime queue competing claims and stale policy snapshots cannot dispatch twice', { timeout: 40000 }, async t => {
  const { store, paths } = await fixture(t);
  const task = await fixtureAction(paths, 'queue');
  const results = await Promise.all([store.claimRuntimeQueueOperation(task), store.claimRuntimeQueueOperation(task)]);
  assert.equal(results.filter(Boolean).length, 1);
  const claim = results.find(Boolean);
  const before = await store.readRuntimeQueueSnapshot(task.sessionId, []);
  await store.upsertSession({ ...before.session, status: 'running', external: { ...before.session.external, activeTurnId: 'other:turn' } });
  const refused = await store.prepareRuntimeQueueDispatch(claim, { observedRun: before.runIdentity, reconciledIdle: true });
  assert.equal(refused.prepared, false);
  assert.equal(refused.task.status, 'queued');
  assert.equal(refused.task.source.runtimeDispatchAttempted, undefined);
});

test('unknown runtime dispatch survives reopen and cannot be retried or overwritten by stale success', { timeout: 40000 }, async t => {
  const { store, paths, open } = await fixture(t);
  const task = await fixtureAction(paths, 'queue');
  const claim = await store.claimRuntimeQueueOperation(task);
  const state = await store.readRuntimeQueueSnapshot(task.sessionId, []);
  const prepared = await store.prepareRuntimeQueueDispatch(claim, { observedRun: state.runIdentity });
  assert.equal(prepared.prepared, true);
  const held = await store.settleRuntimeQueueDispatch(prepared.task, { state: 'unknown', message: 'Provider acknowledgement lost' });
  assert.equal(held.executionEvidence.restartRecovery.state, 'awaiting_provider_receipt');
  assert.equal((await store.getMessageDelivery('delivery:queue')).status, 'failed');
  await store.close();
  const reopened = await open();
  const after = await reopened.readRuntimeQueueSnapshot(task.sessionId, []);
  assert.equal((await reopened.recoverRuntimeQueueOperation(after.running, after.runIdentity)).status, 'running');
  assert.equal(await reopened.claimRuntimeQueueOperation(after.running), null);
  await fixtureAction(paths, 'queueTerminal');
  assert.equal(await reopened.settleRuntimeQueueDispatch(prepared.task, { state: 'failed', message: 'late failure' }), null);
  assert.equal((await reopened.getAgentTask(task.taskId)).status, 'completed');
});

test('lost preparation acknowledgement leaves a durable execution intent without replay', { timeout: 40000 }, async t => {
  const { store, paths, open } = await fixture(t, { createWorker: testWorkerAt(new URL('./fixtures/runtimeQueueCrashWorker.mjs', import.meta.url)) });
  const task = await fixtureAction(paths, 'queue');
  const claim = await store.claimRuntimeQueueOperation(task);
  const state = await store.readRuntimeQueueSnapshot(task.sessionId, []);
  await assert.rejects(store.prepareRuntimeQueueDispatch(claim, { observedRun: state.runIdentity }),
    { code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true });
  await store.close();
  const reopened = await open();
  const after = await reopened.readRuntimeQueueSnapshot(task.sessionId, []);
  assert.equal(after.running.source.runtimeDispatchAttempted, true);
  const recovered = await reopened.recoverRuntimeQueueOperation(after.running, after.runIdentity);
  assert.equal(recovered.status, 'running');
  assert.equal(recovered.executionEvidence.restartRecovery.state, 'awaiting_provider_receipt');
});

test('Git conflict permits direct user discussion while autonomous operations remain queued', { timeout: 40000 }, async t => {
  const { store, paths } = await fixture(t);
  const direct = await fixtureAction(paths, 'queueChat');
  assert.equal((await store.decideRuntimeQueueOperation(direct, true)).decision.allowed, true);
  const autonomous = await fixtureAction(paths, 'queueAutonomous');
  const decision = await store.decideRuntimeQueueOperation(autonomous, false);
  assert.equal(decision.decision.allowed, false);
  assert.equal(decision.decision.code, 'WORKTREE_CONFLICT_OR_RECOVERY');
  assert.equal(await store.claimRuntimeQueueOperation(autonomous, false), null);
  assert.equal((await store.getAgentTask(autonomous.taskId)).status, 'queued');
});

test('read-only discussion revalidates the queue claim and hands its answer to the next native turn', { timeout: 40000 }, async t => {
  const { store, paths, chat } = await fixture(t);
  const queued = await fixtureAction(paths, 'queueChat');
  const claim = await store.claimRuntimeQueueOperation(queued, true);
  const state = await store.readRuntimeQueueSnapshot(queued.sessionId, []);
  const prepared = await store.prepareRuntimeQueueDispatch(claim, { observedRun: state.runIdentity, supportsNoTools: true });
  const turnId = 'workchat-readonly:claim';
  const input = { reference: chat, turnId, taskId: queued.taskId, operation: { kind: 'user', source: { type: 'desktop' } },
    deliveryId: 'delivery:queue' };
  await assert.rejects(store.beginWorkChatReadOnlyTurn({ ...input,
    operationClaim: { sessionId: queued.sessionId, startedAt: 'stale' } }), { code: 'SESSION_BINDING_CHANGED' });
  const started = await store.beginWorkChatReadOnlyTurn({ ...input,
    operationClaim: { sessionId: prepared.task.sessionId, startedAt: prepared.task.startedAt } });
  await store.finishWorkChatReadOnlyTurn({ reference: chat, turnId, claimId: started.claimId,
    status: 'completed', text: 'The merge is waiting for a conflict resolution.' });
  assert.equal(await store.getSessionItem(queued.sessionId, `${turnId}:system`), null);
  const handoff = await store.readWorkChatDiscussionContext(queued.sessionId, null);
  assert.equal(handoff.contextKey, 'workspace-discussion');
  assert.match(handoff.prompt, /merge is waiting/);
  assert.equal((await store.getAgentTask(queued.taskId)).status, 'completed');
});

test("final answer recovery updates one placeholder and survives a store restart", async t => {
  const { store, open } = await fixture(t);
  const binding = event("turn.started");
  await store.ingestProviderEvent(binding);
  const item = { id: "final", turnId: binding.turnId, type: "agentMessage", text: "", presentationRole: "final_answer",
    createdAt: binding.occurredAt, status: "inProgress", turnStatus: "inProgress" };
  await store.ingestProviderEvent({ ...event("assistant.message.started"), itemId: item.id, payload: { item } });
  const route = await store.readProviderIngressContext(binding.providerId, binding.providerSessionId, binding.turnId);
  assert.equal(route.logicalRoute.legacySessionId, "session:one");
  assert.deepEqual(route.missingFinalItems, [{ id: item.id, createdAt: item.createdAt }]);
  const recovery = { ...event("assistant.message.completed"), rawPayload: { source: "provider_history" },
    itemId: item.id, payload: { item: { ...item, text: "original", status: "completed" } } };
  assert.equal((await store.ingestProviderEvent(recovery)).status, "applied");
  await store.ingestProviderEvent(event("turn.completed"));
  await store.close();
  const reopened = await open();
  assert.equal((await reopened.ingestProviderEvent(recovery)).status, "duplicate");
  const read = await reopened.getSessionItem("session:one", item.id);
  assert.equal(read.text, "original");
  assert.equal(read.turnStatus, "completed");
  assert.equal(read.createdAt, item.createdAt);
});

test("committed queue and terminal events advance the parent dispatch and retry a failed receipt in-process", { timeout: 20000 }, async t => {
  let publisher, rejectCompletion = true, attempts = 0;
  const broadcasts = [];
  const {store, paths} = await fixture(t, {onQueueProductEvents: ids => publisher.publishPendingIds(ids)});
  publisher = createProductEventPublisher({ store, now: () => new Date().toISOString(), retryDelayMs: 25,
    eventLog: {append: event => { broadcasts.push(event); return event; }}, sseClients: [],
    reconcileDispatch: async (type, payload) => {
      if (type === "AgentWorkCompleted") {
        attempts++;
        if (rejectCompletion) throw new Error("injected coordination failure");
      }
      await store.taskCoordinationOnRuntimeEvent(type, payload);
    }
  });
  await fixtureAction(paths, "queue");
  const work = await fixtureAction(paths, "attachDispatch");
  async function waitFor(predicate) {
    for (let i=0; i<200; i++) { if (await predicate()) return; await delay(10); }
    assert.fail("dispatch publication did not settle");
  }
  const status = async () => (await store.taskCoordinationGet("dispatch:test")).status;
  const claim = await store.claimRuntimeQueueOperation(work);
  const before = await store.readRuntimeQueueSnapshot(work.sessionId, []);
  const prepared = await store.prepareRuntimeQueueDispatch(claim, {observedRun:before.runIdentity});
  await store.settleRuntimeQueueDispatch(prepared.task, {state:"started", turnId:"turn:one"});
  await waitFor(async () => await status() === "running");
  await store.ingestProviderEvent(event("turn.started"));
  await store.ingestProviderEvent(event("turn.completed","original-completion"));
  await waitFor(() => attempts > 0);
  const pending = await store.readPendingProductEventOutbox(100);
  const completion = pending.find(record => record.type === "AgentWorkCompleted" && record.payload.task.taskId === work.taskId);
  assert.ok(completion);
  assert.equal(await status(), "running");
  rejectCompletion = false;
  await waitFor(async () => await status() === "completed" && !(await store.readPendingProductEvent(completion.outboxId)));
  assert.equal(broadcasts.filter(event => event.eventId === completion.eventId).length, 1);
  assert.equal((await store.getAgentTask(work.taskId)).targetTurnId, "turn:one");
});
