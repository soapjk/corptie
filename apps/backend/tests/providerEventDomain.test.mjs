import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createProductEventPublisher } from "../src/application/productEventPublisher.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AsyncCorptieStore } from "../src/store/asyncCorptieStore.mjs";
import { createProviderEventDomain } from "../src/store/providerEventDomain.mjs";
import { createProviderTerminalDomain } from "../src/store/providerTerminalDomain.mjs";
import { createSessionInteractionDomain } from "../src/store/sessionInteractionDomain.mjs";
import { AsyncProviderEventIngestionService } from "../src/application/asyncProviderEventIngestionService.mjs";
import { createTurnExecutionProbe } from "../src/application/turnExecutionProbeComposition.mjs";
import { recoveredFinalItemEvent } from "../src/application/providerEventEnvelope.mjs";
import { createSessionInteractionCommands } from "../src/application/sessionInteractionCommands.mjs";
import { recoverStartupExecutionOffMainThread } from "../src/store/startupExecutionRecoveryRunner.mjs";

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
  bindingId: "binding:one", logicalSessionId: "session:one", routingVersion: 1, providerEventId, providerSequence: null,
  turnId: "turn:one", type, occurredAt: "2026-11-21T00:00:00Z", receivedAt: "2026-11-21T00:00:00Z", payload: {} });

test("real worker resolves Artifact read scope on the active turn and upgrades an old binding on dispatch", async t => {
  const { createAsyncSessionToolContextResolver } = await import("../src/application/sessionToolScope.mjs");
  const { callArtifactDynamicTool } = await import("../src/application/artifactDynamicTools.mjs");
  const { store, binding } = await fixture(t);
  const resolve = createAsyncSessionToolContextResolver(store);
  const evidence = { kind: "provider-binding", providerBindingId: binding.bindingId };
  const input = { evidence, tool: "corptie_tool_call", arguments: { tool: "corptie_artifact_get" } };
  await store.ingestProviderEvent(event("turn.started"));
  const current = await resolve(input);
  assert.equal(current.metadata.turnId, "turn:one");
  assert.ok(current.metadata.turnExecutionId);
  assert.equal((await resolve({ evidence, tool: "corptie_tool_catalog_search" })).metadata.turnExecutionId, undefined);
  let calls = 0;
  const read = await callArtifactDynamicTool({ get: (scope, id, options) => {
    calls++;
    assert.equal(id, "artifact:one");
    assert.equal(scope.providerBindingId, binding.bindingId);
    assert.equal(options.turnExecutionId, current.metadata.turnExecutionId);
    return { version: options.version };
  } }, { ...current, turnId: "forged", turnExecutionId: "forged", tool: "corptie_artifact_get",
    arguments: { artifact_id: "artifact:one", version: 1 } });
  assert.equal(read.version, 1);
  assert.equal(calls, 1);
  await store.recordSkillRuntimeEvent({ stage: "tool-call", status: "success",
    fixedRoute: { logicalSessionId: binding.logicalSessionId, providerBindingId: binding.bindingId } });
  assert.equal((await resolve(input)).context.binding.toolDelivery, "restricted_gateway");
  await store.ingestProviderEvent(event("turn.completed", "terminal:read"));
  await assert.rejects(current.context.revalidate(), { code: "SESSION_TOOL_SCOPE_REQUIRED" });
  const stale = await resolve(input);
  await assert.rejects(callArtifactDynamicTool({}, { ...stale, tool: "corptie_artifact_get", turnId: "forged" }),
    { code: "ARTIFACT_TURN_REQUIRED" });
});

test("active tools bypass the Store until their single timeline batch and recover through timeline sync", {timeout: 40000}, async t => {
  const counts = new Int32Array(new SharedArrayBuffer(8));
  const {store, paths, binding} = await fixture(t, {
    createWorker: data => testWorkerAt(new URL("./fixtures/messageDomainDelayedAcknowledgementWorker.mjs", import.meta.url))({
      ...data, sqlCounts: counts
    })
  });
  const service = new AsyncProviderEventIngestionService({store, activeReference: () => binding});
  await service.ingest(event("turn.started"));
  const before = await store.readSessionSync(binding.sessionId, null);
  const outbox = await store.readPendingProviderOutboxPage();
  const tool = (type, n, fields = {}) => {
    const id = "probe-tool:" + n;
    return {...event(type, type + n), itemId: id, payload: {item: {
      id, type: "commandExecution", turnId: "turn:one", title: "Test", ...fields
    }}};
  };
  counts.fill(0);
  assert.equal((await service.ingest(tool("tool.started", 1, {command:"input"}))).status, "live");
  for (let n=0; n<100; n++) await service.ingest(tool("tool.progress", 1, {text:"working"}));
  assert.equal(service.tools.snapshot(binding.sessionId)[0].text, "working");
  assert.deepEqual([...counts], [0, 0]);
  assert.equal(await store.getSessionItem(binding.sessionId, "probe-tool:1"), null);
  assert.deepEqual(await store.readSessionSync(binding.sessionId, before.revision), {revision:before.revision});
  const changes = [];
  store.setTimelineDirtyListener(change => changes.push(change.sessionId));
  const end = { ...tool("tool.completed", 1, {text:"done"}), occurredAt: "2026-11-21T00:00:03Z" };
  counts.fill(0);
  const receipts = await Promise.all([service.ingest(end), service.ingest(tool("tool.failed", 2, {text:"error"}))]);
  t.diagnostic("Two tools including the Store receipt [reads, writes] " + JSON.stringify([...counts]));
  assert.equal(counts[1], 3);
  assert.deepEqual(receipts[0], {status:"recorded", saved:2});
  assert.deepEqual(changes, [binding.sessionId]);
  assert.deepEqual(service.tools.snapshot(binding.sessionId), []);
  assert.equal((await service.ingest(end)).status, "duplicate");
  assert.equal((await service.ingest(tool("tool.started", 1))).status, "duplicate");
  assert.deepEqual(await store.readPendingProviderOutboxPage(), outbox);
  const delta = await store.readSessionSync(binding.sessionId, before.revision);
  assert.deepEqual(delta.changes.flatMap(change => change.ops.map(op => op.itemId)), ["probe-tool:1","probe-tool:2"]);
  const stats = await fixtureAction(paths, "toolStats");
  assert.deepEqual({ ...stats, bytes:0 }, {inbox:0, events:0, changes:2, receipts:1, bytes:0});
  assert.ok(stats.bytes > 0 && stats.bytes < 100);
  await service.ingest(event("turn.completed"));
  assert.deepEqual(await fixtureAction(paths, "toolStats"), stats, "settling a turn must not rewrite finished tools");
  const reopened = await fixtureAction(paths, "snapshot");
  assert.equal(reopened.turn.execution_status, "completed");
  const item = await store.getSessionItem(binding.sessionId, "probe-tool:1");
  assert.equal(item.turnStatus, "completed");
  assert.equal(item.createdAt, "2026-11-21T00:00:00Z");
  const execution = JSON.parse(item.rawMetadataJSON).toolExecution;
  assert.equal(execution.input, "input");
  assert.equal(execution.result, "done");
  assert.equal(execution.endedAt, end.occurredAt);
  assert.equal((await store.getSessionItem(binding.sessionId, "probe-tool:2")).status, "failed");
  // A cold service no longer has the live Turn or an inbox entry for the tool.
  const cold = new AsyncProviderEventIngestionService({store, activeReference: () => binding});
  assert.equal((await cold.ingest(tool("tool.started", 1))).status, "duplicate");
  assert.equal((await cold.ingest(tool("tool.progress", 1))).status, "duplicate");
  assert.equal((await cold.ingest(end)).status, "duplicate");
  assert.equal((await store.getSessionItem(binding.sessionId, "probe-tool:1")).status, "completed");
  assert.deepEqual(await fixtureAction(paths, "toolStats"), stats);
});

test("a late tool batch cannot cross a route or overwrite another item", {timeout:40000}, async t => {
  const {store, binding} = await fixture(t);
  await store.ingestProviderEvent(event("turn.started"));
  const entry = {...binding, turnId:"turn:one"};
  const item = { id:"probe-tool:1", type:"mcpToolCall", turnId:entry.turnId, status:"completed", text:"first" };
  for (const mismatch of [{routingVersion:2}, {sessionId:"session:chat"}, {bindingId:"wrong"},
    {providerSessionId:"another"}, {logicalSessionId:"logical:chat"}]) {
    assert.equal((await store.saveProviderToolResults({...entry,...mismatch}, [item])).status, "stale");
  }
  assert.equal(await store.getSessionItem(entry.sessionId, item.id), null);
  await assert.rejects(store.saveProviderToolResults(entry, [{...item, type:"userMessage"}]), {code:"PROVIDER_TOOL_RESULT_INVALID"});
  await store.upsertTimelineItemProjection(entry.sessionId, {id:"other", type:"agentMessage", turnId:entry.turnId, text:"original"});
  assert.equal((await store.saveProviderToolResults(entry, [item, {...item, id:"other"}])).saved, 1);
  assert.equal((await store.saveProviderToolResults(entry, [{ ...item, text:"again" }])).saved, 0);
  assert.equal((await store.getSessionItem(entry.sessionId, item.id)).text, "first");
  assert.equal((await store.getSessionItem(entry.sessionId, "other")).text, "original");
});

test("Provider domain factories cannot touch synchronous Store from the event loop", () => {
  const forbidden = new Proxy({}, { get() { assert.fail("main-thread Store access"); } });
  for (const create of [createProviderEventDomain, createProviderTerminalDomain]) assert.throws(() => create(forbidden, {}), /database Worker/);
  assert.throws(() => createSessionInteractionDomain(forbidden), /database Worker/);
});

test("Provider inbox, Turn, message, work, Task and durable terminal wake share one commit", { timeout: 40000 }, async t => {
  const { store, paths, binding } = await fixture(t);
  await store.ingestProviderEvent(event("turn.started"));
  const target = await store.readSessionInterruptTarget(binding.logicalSessionId);
  assert.equal(target.logicalSessionId, "session:one");
  assert.equal(target.sessionId, binding.sessionId);
  assert.equal(target.turnId, "turn:one");
  assert.equal(target.providerSessionId, "native:one");
  assert.equal(target.bindingId, "binding:one");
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

test("stopping an idle restored turn releases its receipt wait and preserves the paused follow-up", async t => {
  const { store: first, paths, binding, open } = await fixture(t);
  await first.ingestProviderEvent({ ...event("turn.started"), payload: { turn: { nativeTurnId: "native-turn" } } });
  await first.ingestProviderEvent({ ...event("assistant.message.delta"), itemId: "progress",
    payload: { item: { id: "progress", type: "agentMessage", turnId: "turn:one", text: "partial answer",
      presentationRole: "commentary", status: "inProgress", turnStatus: "inProgress" } } });
  await first.close();
  await recoverStartupExecutionOffMainThread(paths);
  const store = await open();
  const { sessionId } = binding;
  assert.equal((await store.getAgentTask("message:one")).executionEvidence.restartRecovery.state, "awaiting_provider_receipt");
  await store.ingestProviderEvent({ ...event("provider.error"), payload: { willRetry: true, failureScope: "turn",
    error: { code: "PROVIDER_RESPONSE_DELAYED", message: "still checking" } } });
  await store.admitUserMessage({ sessionId, binding, agentId: "agent:events", deliveryId: "delivery:next",
    messageId: "message:next", text: "follow-up", content: { text: "follow-up", images: [] },
    source: { type: "desktop" }, createdAt: new Date().toISOString() });
  const { interruptUnifiedSession } = createSessionInteractionCommands({ store,
    pauseForUserInterrupt: target => store.setMessageQueuePaused(sessionId, true, null, target),
    sessionApplicationService: { interrupt: async (_, { expectedExecution, userStop }) => {
      assert.equal(userStop, true);
      throw Object.assign(new Error("idle"), { code: "PROVIDER_TURN_NOT_ACTIVE",
        providerSessionId: expectedExecution.providerSessionId, turnId: expectedExecution.turnId });
    } },
    providerEventIngestion: new AsyncProviderEventIngestionService({ store }),
    now: () => new Date().toISOString(), handleCommittedProviderTerminalLifecycle() {}, emitEvent() {} });
  const result = await interruptUnifiedSession(sessionId, { type: "desktop" },
    { expectedTurnId: "turn:one", expectedBindingId: binding.bindingId, returnQueueState: true });
  assert.equal(result.messageQueue.paused, true);
  assert.equal(result.messageQueue.count, 1);
  assert.equal(result.session.status, "cancelled");
  assert.equal(result.session.summary, "本轮执行已停止。");
  assert.equal(result.session.capabilities.canSend, true);
  assert.equal(result.session.capabilities.canInterrupt, false);
  assert.equal((await store.readSessionInterruptTarget(sessionId, { includeRunningWork: true })).turnId, null);
  const progress = await store.getSessionItem(sessionId, "progress");
  assert.equal(progress.turnStatus, "cancelled");
  assert.equal(progress.text, "partial answer");
  assert.equal((await store.getMessageDelivery("delivery:one")).status, "cancelled");
  assert.equal((await store.getAgentTask("message:one")).executionEvidence.restartRecovery.state, "resolved");
  assert.equal((await store.readPendingProviderTerminalEffects())[0].event.payload.suppressAutomaticContinuation, true);
  const snapshot = await store.readRuntimeQueueSnapshot(sessionId, ["message:next"], true);
  assert.equal(snapshot.priorUnsettled, false);
  assert.equal(snapshot.running, null);
  assert.equal(snapshot.queueHead, "message:next");
  const [next] = snapshot.queued;
  assert.equal((await store.getMessageDelivery("delivery:next")).attemptCount, 0);
  assert.equal((await store.decideRuntimeQueueOperation(next)).decision.code, "MESSAGE_QUEUE_PAUSED");
  await store.setMessageQueuePaused(sessionId, false, result.messageQueue.generation);
  assert.equal((await store.claimRuntimeQueueOperation(next)).operationId, "message:next");
  assert.equal(await store.claimRuntimeQueueOperation(next), null);
});

test("a terminal outbox failure rolls back every terminal projection", { timeout: 40000 }, async t => {
  const { store, paths } = await fixture(t);
  await store.ingestProviderEvent(event("turn.started"));
  await fixtureAction(paths, "rejectTerminal");
  const terminal = { ...event("turn.completed", "terminal:one"),
    occurredAt: new Date().toISOString(), turnUsage: { total: 300 } };
  await assert.rejects(store.ingestProviderEvent(terminal), /terminal outbox fault/);
  assert.equal((await store.readTurnTokenReport(7)).buckets.flatMap(bucket => bucket.engines).length, 0);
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

test("Session scope reads reject stale execution identities and cannot revise ownership", { timeout: 40000 }, async t => {
  const { store } = await fixture(t);
  const scope = { sessionId: "session:one", logicalSessionId: "session:one", bindingId: "binding:one", routingVersion: 1 };
  const {task} = await store.readBoundWorkerSessionForActor("agent:events", scope, true);
  assert.equal(task.delivery_revision, null);
  assert.equal(task.id, "session:one");
  assert.equal(task.title, "Events", "the bound Session owns the title");
  await assert.rejects(store.readBoundWorkerSessionForActor("agent:other", scope), { code: "SESSION_ACTOR_MISMATCH" });
  await assert.rejects(store.readBoundWorkerSessionForActor("agent:events", { ...scope, bindingId: "replaced" }), { code: "SESSION_BINDING_CHANGED" });
  assert.equal(store.reviseBoundWorkerSessionForActor,undefined);
  await assert.rejects(store.readBoundWorkerSessionForActor("agent:events",{...scope,routingVersion:99}),{code:"SESSION_BINDING_CHANGED"});
  assert.equal((await store.getWorkerSession(task.id)).title, task.title);
});

test("project discussion keeps its dispatch claim across restart and wakes exactly once on late completion", {timeout: 40000}, async t => {
  const {store, open, chat, paths} = await fixture(t);
  const queued = await fixtureAction(paths, "queueChat");
  const claim = await store.claimRuntimeQueueOperation(queued, true);
  const state = await store.readRuntimeQueueSnapshot(queued.sessionId, []);
  const options = {observedRun: state.runIdentity, supportsNoTools: true};
  assert.equal(await store.prepareRuntimeQueueDispatch({...claim, startedAt: "stale"}, options), null);
  const {task} = await store.prepareRuntimeQueueDispatch(claim, options);
  const dispatch = {sessionId: chat.sessionId, deliveryId: "delivery:queue", reference: chat, startedAt: task.startedAt};
  assert.ok((await store.beginMessageDispatch(dispatch)).allowed);
  assert.equal((await store.beginMessageDispatch({...dispatch, deliveryId: null})).code, "SESSION_BUSY");
  const turnId = "project-discussion";
  await store.settleRuntimeQueueDispatch(task, {state: "unknown", code: "PROVIDER_DISPATCH_TIMEOUT",
    bindingId: chat.bindingId, routingVersion: chat.routingVersion, deliveryId: dispatch.deliveryId, providerTurnId: turnId});
  await store.close();
  const reopened = await open();
  await assert.rejects(reopened.recordMessageDispatchReceipt({...dispatch, timestamp: new Date().toISOString(),
    result: {delivery: "accepted", turnId: "unrelated"}}), {code: "PROVIDER_SEND_RECEIPT_CORRELATION_CONFLICT"});
  const {sessionId, ...binding} = chat;
  const terminal = {...event("turn.completed"), ...binding, turnId};
  const result = await reopened.ingestProviderEvent(terminal);
  assert.equal(result.session.status, "complete");
  assert.equal((await reopened.getAgentTask(task.operationId)).status, "completed");
  assert.equal((await reopened.ingestProviderEvent(terminal)).status, "duplicate");
  assert.equal((await reopened.readPendingProviderTerminalEffects()).length, 1);
});

test("lost commit acknowledgement recovers exact receipt without replaying Provider actions", { timeout: 40000 }, async t => {
  const { store, paths, open } = await fixture(t, { createWorker: testWorkerAt(new URL("./fixtures/providerEventCrashWorker.mjs", import.meta.url)) });
  // The writer exits after COMMIT. Its durable result must be the original
  // applied result, not the duplicate a replay would return.
  const receipt = await store.ingestProviderEvent(event("turn.completed", "terminal:one"));
  assert.equal(receipt.status, "applied");
  assert.equal(receipt.event.providerEventId, "terminal:one");
  await store.close();
  const recovered = await open();
  assert.equal((await recovered.readProviderEventReceipt("test-provider", "native:one", "terminal:one")).status, "applied");
  const effects = await recovered.readPendingProviderTerminalEffects();
  assert.equal(effects.length, 1);
  assert.equal(effects[0].effectId, receipt.terminalEffectId);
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
  assert.equal((await reopened.getAgentTask(task.operationId)).status, 'completed');
});

test('lost preparation acknowledgement leaves a durable execution intent without replay', { timeout: 40000 }, async t => {
  const { store, paths, open } = await fixture(t, { createWorker: testWorkerAt(new URL('./fixtures/runtimeQueueCrashWorker.mjs', import.meta.url)) });
  const task = await fixtureAction(paths, 'queue');
  const claim = await store.claimRuntimeQueueOperation(task);
  const state = await store.readRuntimeQueueSnapshot(task.sessionId, []);
  const prepared = await store.prepareRuntimeQueueDispatch(claim, { observedRun: state.runIdentity });
  assert.equal(prepared.prepared, true);
  assert.equal(prepared.task.operationId, task.operationId);
  assert.equal(prepared.task.source.runtimeDispatchAttempted, true);
  await store.close();
  const reopened = await open();
  const after = await reopened.readRuntimeQueueSnapshot(task.sessionId, []);
  assert.equal(after.running.source.runtimeDispatchAttempted, true);
  assert.equal(after.running.startedAt, prepared.task.startedAt);
  assert.equal(await reopened.prepareRuntimeQueueDispatch(after.running, {observedRun: after.runIdentity}), null);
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
  assert.equal((await store.getAgentTask(autonomous.operationId)).status, 'queued');
});

test("the first native dispatch inherits a settled legacy read-only discussion only on its original route", {timeout: 40000}, async t => {
  const {store, chat} = await fixture(t);
  const {sessionId, ...binding} = chat;
  const turnId = "projectchat-readonly:claim";
  const item = {id: "discussion", turnId, type: "agentMessage", text: "The merge is waiting for a conflict resolution.",
    status: "completed", turnStatus: "completed", presentationRole: "final_answer", createdAt: new Date().toISOString()};
  await store.ingestProviderEvent({...event("assistant.message.completed"), ...binding, turnId, itemId: item.id, payload: {item}});
  await store.ingestProviderEvent({...event("turn.completed"), ...binding, turnId});
  const context = reference => store.readMessageContextInputs({reference, mentions: [], legacyDiscussion: true});
  await assert.rejects(context({...chat, bindingId: "stale"}), {code: "SESSION_BINDING_CHANGED"});
  const {discussion} = await context(chat);
  assert.equal(discussion.contextKey, "workspace-discussion");
  assert.match(discussion.prompt, /merge is waiting/);
  await store.ingestProviderEvent({...event("turn.completed", "next-native"), ...binding,
    turnId: "native", occurredAt: new Date().toISOString(), receivedAt: new Date().toISOString()});
  assert.equal((await context(chat)).discussion, null);
});

test("a probe recovers an entirely missing final answer before committing the terminal Turn", async t => {
  const { store, binding, paths, open } = await fixture(t);
  const start = event("turn.started");
  await store.ingestProviderEvent(start);
  const entry = { ...binding, turnId: start.turnId };
  const before = await store.readSessionSync(binding.sessionId, null);
  const item = { id: "answer", turnId: start.turnId, type: "agentMessage", text: "完整正文",
    status: "completed", presentationRole: "final_answer", turnStatus: "completed" };
  const timestamp = "2026-11-21T00:05:12Z";
  const observed = [];
  const probe = createTurnExecutionProbe({ store, now: () => timestamp,
    registry: { get: () => ({ descriptor: { capabilities: ["turn.execution.probe"] } }),
      invoke: async (_provider, _operation, _reference, turnId, missing) => {
        assert.deepEqual(missing, []);
        return { providerSessionId: binding.providerSessionId, turnId, state: "terminal", terminalStatus: "completed",
          reasonCode: "ACP_PROMPT_OBSERVED", source: "acp-prompt", recoveredItems: [item] };
      } },
    ingestion: new AsyncProviderEventIngestionService({ store, observe: ({ event }) => observed.push(event.type) }),
    onTerminal() {}
  });
  t.after(() => probe.close());
  probe.request(entry);
  await probe.run(probe.entries.get(probe.key(entry)));
  assert.deepEqual(observed, ["assistant.message.completed", "turn.completed"]);
  const { turn } = await fixtureAction(paths, "snapshot");
  assert.equal(turn.execution_status, "completed");
  assert.equal(turn.final_item_id, item.id);
  const sync = await store.readSessionSync(binding.sessionId, before.revision);
  const ops = sync.changes.flatMap(change => change.ops);
  assert.ok(ops.some(op => op.op === "message.upsert" && op.messageId === item.id
    && op.phase === "final" && op.text === item.text));
  assert.deepEqual(ops.find(op => op.op === "turn.finish").finalMessageIds, [item.id]);
  assert.equal((await store.ingestProviderEvent(recoveredFinalItemEvent(binding, { ...item, id: "late" }, timestamp))).status, "stale");
  await store.ingestProviderEvent({ ...event("assistant.message.delta"), itemId: item.id,
    payload: { item: { ...item, status: "streaming", turnStatus: "inProgress", text: "完整" } } });
  assert.equal((await store.getSessionItem(binding.sessionId, item.id)).text, item.text);
  await store.close();
  const reopened = await open();
  const page = (await reopened.readSessionSync(binding.sessionId, null)).page;
  assert.deepEqual(page.items.filter(i => i.id === item.id).map(i => i.text), [item.text]);
});

test("recovery extends only the matching partial answer and never replaces committed text", async t => {
  const { store, binding } = await fixture(t);
  const start = event("turn.started");
  const item = { id: "partial", turnId: start.turnId, type: "agentMessage", text: "start",
    status: "streaming", presentationRole: "final_answer", createdAt: start.occurredAt };
  const recover = patch => store.ingestProviderEvent(recoveredFinalItemEvent(binding,
    { ...item, status: "completed", text: "start to finish", ...patch }, start.receivedAt));
  assert.equal((await recover({})).status, "stale");
  await store.ingestProviderEvent(start);
  await store.ingestProviderEvent({ ...event("assistant.message.started"), itemId: item.id, payload: { item } });
  const context = await store.readProviderIngressContext(binding.providerId, binding.providerSessionId, item.turnId);
  assert.deepEqual(context.missingFinalItems, [{ id: item.id, createdAt: item.createdAt }]);
  for (const patch of [{ turnId: "other" }, { text: "different" }, { text: " " }, { presentationRole: "commentary" }]) {
    assert.equal((await recover(patch)).status, "stale");
  }
  assert.equal((await recover({})).status, "applied");
  assert.equal((await recover({ text: "stale cache" })).status, "duplicate");
  assert.equal((await store.getSessionItem(binding.sessionId, item.id)).text, "start to finish");
  const next = await store.readProviderIngressContext(binding.providerId, binding.providerSessionId, item.turnId);
  assert.deepEqual(next.completedFinalItemIds, [item.id]);
  assert.deepEqual(next.missingFinalItems, []);
  const blank = { ...item, id: "empty", text: " \t\r\n ", status: "completed" };
  await store.ingestProviderEvent({ ...event("assistant.message.completed"), itemId: blank.id, payload: { item: blank } });
  const contextWithBlank = await store.readProviderIngressContext(binding.providerId, binding.providerSessionId, item.turnId);
  assert.deepEqual(contextWithBlank.completedFinalItemIds, [item.id]);
  assert.equal((await recover({ id: blank.id })).status, "applied");
  assert.equal((await store.getSessionItem(binding.sessionId, blank.id)).text, "start to finish");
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
  const completion = pending.find(record => record.type === "AgentWorkCompleted" && record.payload.task.operationId === work.operationId);
  assert.ok(completion);
  assert.equal(await status(), "running");
  rejectCompletion = false;
  await waitFor(async () => await status() === "completed" && !(await store.readPendingProductEvent(completion.outboxId)));
  assert.equal(broadcasts.filter(event => event.eventId === completion.eventId).length, 1);
  assert.equal((await store.getAgentTask(work.operationId)).targetTurnId, "turn:one");
});

test("duplicate Provider events and stale observations need no writer, changed content still conflicts", async t => {
  const { store, paths, binding } = await fixture(t);
  const input = event("turn.started");
  assert.equal((await store.ingestProviderEvent(input)).status, "applied");
  const db = new DatabaseSync(paths.dbPath);
  const count = () => db.prepare("SELECT count(*) n FROM store_write_receipts").get().n;
  const before = count();
  try {
    db.exec("BEGIN IMMEDIATE");
    assert.equal((await store.ingestProviderEvent(input)).status, "duplicate");
    await assert.rejects(store.ingestProviderEvent({ ...input, payload: { different: true } }), { code: "PROVIDER_EVENT_ID_CONFLICT" });
    const entry = { ...binding, turnId: "turn:one" };
    assert.equal((await store.ingestProviderObservation({ entry, event: input })).status, "duplicate");
    const stale = { ...entry, bindingId: "old" };
    assert.equal((await store.ingestProviderObservation({ entry: stale, event: input })).status, "stale");
    const item = { id: "probe-tool:1", type: "mcpToolCall", turnId: stale.turnId, status: "completed", text: "content" };
    assert.equal((await store.saveProviderToolResults(stale, [item])).status, "stale");
    db.exec("ROLLBACK");
    assert.equal(count(), before);
  } finally { db.close(); }
});

test("turn usage shares terminal ingestion, can fill one missing report and is private to device statistics", async t => {
  const { store, paths, binding, open } = await fixture(t);
  const service = new AsyncProviderEventIngestionService({ store, activeReference: () => binding });
  const now = new Date().toISOString();
  const entry = (type, id, extra = {}) => ({ ...event(type, id), receivedAt: now, occurredAt: now, ...extra });
  const rows = async reader => (await reader.readTurnTokenReport(7)).buckets.flatMap(b => b.engines);
  await service.ingest(entry("turn.started", "start"));
  await service.ingest(entry("usage.updated", "context", { payload: { tokenUsage: { totalTokens: 100000 } } }));
  assert.deepEqual(await rows(store), []);
  const missing = entry("turn.cancelled", "end", { turnUsage: {} });
  assert.equal((await service.ingest(missing)).status, "applied");
  const [gap] = await rows(store);
  assert.equal(gap.turns, 1);
  assert.equal(gap.total, null);
  assert.equal(gap.measured, 0);
  const late = entry("turn.completed", "confirmed", { occurredAt: new Date(Date.now() + 86400000).toISOString(),
    turnUsage: { total: 600, input: 500, output: 100, read: 300, write: 80, thought: 40 } });
  const applied = await service.ingest(late);
  assert.equal(applied.status, "applied");
  assert.doesNotMatch(JSON.stringify([applied.event, applied.sessionEvent, applied.outbox]), /turnUsage/);
  assert.equal((await service.ingest(late)).status, "duplicate");
  await service.ingest(entry("turn.completed", "other-notification", { turnUsage: { total: 900 } }));
  const expected = [{ providerId: binding.providerId, turns: 1, measured: 1, total: 600, input: 500,
    output: 100, cacheRead: 300, cacheWrite: 80, thought: 40 }];
  assert.deepEqual(await rows(store), expected);
  const db = new DatabaseSync(paths.dbPath, { readOnly: true });
  try {
    const stored = db.prepare("SELECT ended_ms FROM turn_token_usage").all();
    assert.deepEqual(stored.map(r => r.ended_ms), [Date.parse(now)]);
  } finally { db.close(); }
  await store.close();
  assert.deepEqual(await rows(await open()), expected);
});

test("single reader and writer terminal latency with and without a concurrent device report",
  { skip: !process.env.CORPTIE_USAGE_BENCH, timeout: 120000 }, async t => {
    let writer, readQueue;
    const { store, binding } = await fixture(t, {
      readConcurrency: 1, writeConcurrency: 1, slowOperationMs: 1,
      onSlowOperation(signal) {
        if (signal.method === "ingestProviderEvent" && signal.outcome === "slow_execution") writer = signal;
        if (signal.method === "readSessionSync" && signal.outcome === "slow_queue_wait") readQueue = signal.queueWaitMs;
      }
    });
    const measurements = { baseline: [], recording: [], threeClients: [] };
    const names = Object.keys(measurements);
    // Interleave modes so that a cold connection and increasing history do
    // not systematically penalize the same side. All use the real writer.
    const warmup = 10;
    for (let i = 0; i < warmup + 200; i++) {
      for (let j = 0; j < names.length; j++) {
        const name = names[(i + j) % names.length];
        const turnId = "run:" + String(i * names.length + j).padStart(4, "0");
        const make = type => {
          const timestamp = new Date().toISOString();
          return { ...event(type, type + turnId), turnId, occurredAt: timestamp, receivedAt: timestamp };
        };
        assert.equal((await store.ingestProviderEvent(make("turn.started"))).status, "applied");
        const terminal = make("turn.completed");
        if (name !== "baseline") terminal.turnUsage = {
          total: 600, input: 500, output: 100, read: 300, write: 80, thought: 40
        };
        writer = null;
        readQueue = 0; // Queue waits are reported at integer millisecond resolution.
        const clients = name === "threeClients"
          ? [1, 7, 30].map(days => store.readTurnTokenReport(days)) : [];
        const start = performance.now();
        const finishing = store.ingestProviderEvent(terminal).then(result => ({ result, elapsed: performance.now() - start }));
        const opened = performance.now();
        const opening = store.readSessionSync(binding.sessionId, null).then(() => performance.now() - opened);
        const [{ result, elapsed }, open] = await Promise.all([finishing, opening, ...clients]);
        assert.equal(result.status, "applied");
        const { projectionStartedAtMs, projectionEndedAtMs } = result.measurement;
        if (i >= warmup) measurements[name].push({
          elapsed, open, readQueue, projection: projectionEndedAtMs - projectionStartedAtMs,
          commit: writer?.commitMs, writeQueue: writer?.queueWaitMs
        });
      }
    }
    for (const [mode, samples] of Object.entries(measurements)) {
      const p95 = key => {
        const values = samples.map(row => row[key]).filter(Number.isFinite).sort((a,b) => a-b);
        return values[Math.ceil(values.length * .95) - 1]?.toFixed(2);
      };
      t.diagnostic(JSON.stringify({ mode, samples: samples.length, terminalP95Ms: p95("elapsed"),
        projectionP95Ms: p95("projection"), measuredCommits: samples.filter(row => row.commit != null).length,
        commitP95Ms: p95("commit"), writeQueueP95Ms: p95("writeQueue"),
        openP95Ms: p95("open"), readQueueP95Ms: p95("readQueue") }));
    }
  });

test("a lost response can only be settled by its original action and a replay receipt",async t=>{
  const {store,binding}=await fixture(t);
  await store.ingestProviderEvent(event("turn.started"));
  const entry={...binding,turnId:"turn:one"};
  const put=(status,data)=>store.saveProviderToolResults(entry,[{id:"wrapped",type:"commandExecution",turnId:entry.turnId,
    status,text:"receipt",rawMetadataJSON:JSON.stringify({toolExecution:{name:"corptie_execution_checklist_manage",
      schemaVersion:1,toolId:"wrapped",status,checklist:{action:"add",...data}}})}]);
  const errorCode="CHECKLIST_RESPONSE_LOST";
  assert.equal((await put("failed",{errorCode})).saved,1);
  const settled={replayed:true,previousErrorCode:errorCode,completedCount:1,totalSteps:2};
  assert.equal((await put("completed",{...settled,replayed:false})).saved,0);
  assert.equal((await put("completed",{...settled,action:"status"})).saved,0);
  assert.equal((await put("completed",settled)).saved,1);
  assert.equal((await store.getSessionItem(entry.sessionId,"wrapped")).status,"completed");
  assert.equal((await put("failed",{errorCode})).saved,0);
});
