import { prepareLegacySchemaFixture } from "./helpers/legacySchemaFixture.mjs";
import {drainCoordinationTestEffects,committedProductEvents} from './helpers/coordinationEffectsTest.mjs';
import {CoordinationEffectDispatcher} from "../src/application/coordinationEffectDispatcher.mjs";
import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import {seedCoordinationStartupReceipt} from "./helpers/coordinationStartupTestReceipt.mjs";
import {AsyncSessionMailboxService} from "../src/application/asyncCoordinationServices.mjs";
import { createWorkerSessionExecutionComposition } from "../src/application/taskExecutionComposition.mjs";
import { CodexProviderRuntime } from "../src/agent-provider/bootstrap/codexProviderRuntime.mjs";
import { BackgroundAgentService } from "../src/application/backgroundAgentService.mjs";
import { createCodexSessionCreator } from "../src/adapters/codexSessionCreator.mjs";
import { ClaudeAgentManager } from "../src/adapters/claudeAgentManager.mjs";
import { createProviderSessionRouteBootstrap } from "../src/application/providerSessionRouteBootstrap.mjs";
import { createSessionApplicationComposition } from "../src/application/sessionApplicationComposition.mjs";
import { AGENT_PROVIDER_CAPABILITIES as C } from "../src/agent-provider/contracts.mjs";
import { createSessionToolBindingProjection } from "../src/application/sessionToolBindingProjection.mjs";
import { coordinationCreationPolicy, coordinationExecutionPolicy } from "../src/domain/coordinationDelegation.mjs";
import { SessionChannelService } from "../src/collaboration/sessionChannelService.mjs";
import test from "node:test";
import { CoordinationDecisionService } from "../src/application/coordinationDecisionService.mjs";
import { RESTART_INTERRUPTION } from "../src/store/startupExecutionRepair.mjs";
import { reconcileStartupQueue } from "../src/application/backendStartupMaintenance.mjs";
import { ExecutionChecklistContinuationService } from "../src/application/executionChecklistContinuationService.mjs";
import { ExecutionChecklistService } from "../src/application/executionChecklistService.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { fork } from "node:child_process";
import { once } from "node:events";
import { createServer as createNetServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { ensureDataRootLayout, resolveDataRootLayout } from "../src/runtime/dataRootLayout.mjs";
import { ScheduledSessionTaskService } from "../src/application/scheduledSessionTaskService.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv from "ajv";
import { workerIncludingDeleted } from "../src/store/coordinationWorkerSession.mjs";
import { readChildOutlineActivity } from "../src/store/repositories/childOutlineActivity.mjs";
import { classifyWorkerSessionDeliveryParticipation } from "../src/store/repositories/taskHierarchyRepository.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { CollaborationCore } from "../src/collaboration/collaborationCore.mjs";
import { SessionMailboxService } from "../src/application/sessionMailboxService.mjs";
import { createSessionCollaborationComposition } from "../src/application/sessionCollaborationComposition.mjs";
import { TaskCoordinationService } from "../src/application/taskCoordinationService.mjs";
import { CoordinationRequestService } from "../src/application/coordinationRequestService.mjs";
import { ShadowSessionService } from "../src/application/shadowSessionService.mjs";
import { ChildTaskReclamationService } from "../src/application/childTaskReclamationService.mjs";
import { buildTaskCoordinationContext } from "../src/application/projectSessionContext.mjs";
import { collaborationDynamicTools, callCollaborationDynamicTool } from "../src/collaboration/collaborationDynamicTools.mjs";
import { handleCollaborationHttpRequest } from "../src/collaboration/collaborationHttpApi.mjs";
import { Readable } from "node:stream";
import { createDetailBusinessActionPorts } from "../src/application/detailBusinessActionPorts.mjs";
import { createDetailActionRegistry } from "../src/application/detailActionService.mjs";
import { projectNativeBusinessDocument } from "../src/application/detailNativeBusinessProjection.mjs";
import { createLocalDetailBusinessActionService } from "../src/application/detailBusinessActionComposition.mjs";
import { ClientSessionAPI } from "./helpers/clientSessionTestAPI.mjs";
import { ClientInspectorAPI } from "../src/application/clientInspectorAPI.mjs";
import { ClientDeviceAuthority } from "../src/application/clientDeviceAuthority.mjs";
import { ClientDeviceGateway } from "../src/application/clientDeviceGateway.mjs";
import { createServer } from "node:http";
import { CoordinationTurnService } from "../src/application/coordinationTurnService.mjs";
import { SessionApplicationService } from "../src/agent-provider/sessionApplicationService.mjs";
import { ToolHostService } from "../src/application/toolHostService.mjs";
import { eventHasAgentMessage } from "../src/store/sessionEventSemantics.mjs";
import { createProductEventPublisher } from "../src/application/productEventPublisher.mjs";
import { AsyncCorptieStore } from "../src/store/asyncCorptieStore.mjs";
import { CoordinationReadService } from "../src/application/coordinationReadService.mjs";
import { repairDuplicateCoordinationSummaries } from "../src/application/coordinationSummaryRepair.mjs";
import { publicClientMessage } from "../src/application/publicClientMessage.mjs";
import { readSessionSync } from "../src/store/sessionSyncRead.mjs";

const nextTick = () => new Promise(resolve => setImmediate(resolve));
function legacyUpwardMessage(channels, input) {
  return channels.requestChannel(input);
}

for (const provider of ["codex-app-server", "claude-sdk", "openclacky"]) test(`ordinary child admission reserves and restores a summary without changing user-input mode (${provider})`, async t => {
  const f = await recoveryFixture(t, provider);
  (await f.remove());
  f.store.db.run("DELETE FROM coordination_shadow_sessions WHERE main_session_id='session:parent'");
  (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: false }));
  const id = (await f.coordinator.acceptDispatch(f.source, { items: [f.item("ordinary_summary")] })).dispatches[0].dispatchId;
  assert.ok((await f.shadow.forMain("session:parent")));
  await f.coordinator.runDispatch(id); await f.shadow.requestRecovery("session:parent");
  assert.equal(f.store.getWorkerSession(f.parent.id).coordination_enabled, 0);
  assert.equal((await f.shadow.resolveRecipient("session:parent")).role, "summary-shadow");
  const child = f.store.getWorkerSession((await f.coordinator.get(id)).target_worker_session_id);
  const childId = f.store.getLogicalSessionByLegacySessionId(child.legacy_session_id).logicalSessionId;
  assert.equal(f.store.getLogicalSession(childId).parentLogicalSessionId, "session:parent");
  assert.equal(childId, child.id);
  assert.equal(child.parent_logical_session_id, f.parent.id);
  assert.equal(f.store.getSessionOwnership(childId).parentLogicalSessionId, f.parent.id);
  for (const [senderSessionId, recipientSessionId] of [["session:parent", childId], [childId, "session:parent"]]) {
    const envelope = { message: { senderSessionId, recipientSessionId } };
    assert.equal((await f.shadow.channelRecipient(envelope)), (await f.shadow.forMain("session:parent")).shadow_session_id);
    assert.equal(envelope.message.senderSessionId, senderSessionId);
    assert.equal(envelope.message.recipientSessionId, recipientSessionId);
  }
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_mailbox_messages WHERE recipient_session_id='session:parent'").n, 0);
});

test("ordinary children recovered without a review contract keep their results until reclamation is requested", async t => {
  const f = await recoveryFixture(t);
  (await f.remove()); f.store.db.run("DELETE FROM coordination_shadow_sessions WHERE main_session_id='session:parent'");
  (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: false }));
  const child = f.child("Manual_child"), meta = f.open("manual_child", child.id);
  f.child("Still_working_sibling");
  (await f.coordinator.recover()); await f.shadow.requestRecovery("session:parent");
  const shadowId = (await f.shadow.forMain("session:parent")).shadow_session_id;
  historyItem(f, meta.sessionId, "ready-evidence", "Verified independent result");
  const report = (await f.shadow.publish({ shadowId, turnId: "ordinary-review", revision: 0, body: "Verified and ready for delivery" }));
  const delivered = [];
  f.shadow.deliverChild = async workerSessionId => { delivered.push(workerSessionId); return { operationId: "delivery:reviewed" }; };
  await assert.rejects(f.shadow.deliver({shadowId,workerSessionId:child.id,reportId:report.report_id,evidence:["ready-evidence"]}),{code:"CHILD_MODEL_REVIEW_NOT_REQUESTED"});
  assert.deepEqual(delivered,[]);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM coordination_shadow_reclamation WHERE worker_session_id=?",[child.id]).n,0);
  assert.equal(f.store.listAgentTasksForSession(f.source.sessionId).length, 0);
});

test("an unstarted Channel handoff carries a differently worded final from the same execution once", async t => {
  const f = await fixture(t);
  f.store.db.run("UPDATE sessions SET status='idle' WHERE id=?", [f.source.sessionId]);
  const id = (await f.coordinator.acceptDispatch(f.source, { items: [f.item("merged-final")] })).dispatches[0].dispatchId;
  await f.coordinator.runDispatch(id);
  const project = f.store.updateAgentTask((await f.coordinator.get(id)).operation_id, { status: "running", targetTurnId: "merge-result-turn" });
  const child = f.store.getLogicalSessionByLegacySessionId(project.sessionId);
  const channels = new SessionChannelService({ store: f.store, collaborationCore: f.core });
  const sent = legacyUpwardMessage(channels, { requestingSessionId: child.logicalSessionId, recipientSessionId: "session:parent",
    body: "Code and test files are ready", messageKind: "message", deliveryIntent: "action_required", idempotencyKey: "merge-handoff" });
  const deliveryId = sent.delivery.deliveryId;
  f.store.enqueueAgentTask({ operationId: "channel:queued-result", sessionId: f.source.sessionId, agentId: f.role.agentId,
    kind: "collaboration", priority: 50, channelDeliveryId: deliveryId, text: "handoff", source: { type: "session_channel", deliveryId } });
  f.store.upsertTimelineItemProjection(project.sessionId, { id: "final:merged", turnId: "merge-result-turn", type: "agentMessage",
    text: "Final result with additional verification limitations", status: "completed", createdAt: new Date().toISOString() });
  (await f.coordinator.onRuntimeEvent("AgentWorkCompleted", { task: f.store.updateAgentTask(project.operationId, { status: "completed" }) }));
  (await f.coordinator.flushReports());
  const receipt = f.store.selectOne("SELECT * FROM coordination_result_receipts WHERE dispatch_id=?", [id]);
  assert.equal(receipt.channel_message_id, sent.message.messageId);
  const envelope = channels.getDeliveryEnvelope(deliveryId);
  assert.equal(envelope.message.body, "Code and test files are ready");
  assert.equal(envelope.executionResults[0].messageId, "final:merged");
  assert.match(envelope.executionResults[0].text, /additional verification limitations/);
  (await f.coordinator.flushReports());
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_mailbox_messages WHERE recipient_session_id='session:parent'").n, 1);
});

test("legacy queued Channel work moves to the ordinary-mode summary before dispatch without changing the sender", async t => {
  const f = await recoveryFixture(t);
  (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: false }));
  const child = f.child("Legacy_channel_child"), meta = f.open("legacy_channel_child", child.id);
  const channels = new SessionChannelService({ store: f.store, collaborationCore: f.core });
  const sent = legacyUpwardMessage(channels, { requestingSessionId: child.id, recipientSessionId: "session:parent",
    body: "Need a cross-module decision", messageKind: "question", deliveryIntent: "response_required", idempotencyKey: "legacy-question" });
  const deliveryId = sent.delivery.deliveryId;
  const operation = f.store.enqueueAgentTask({ operationId: "legacy-channel-project", sessionId: f.source.sessionId, agentId: f.role.agentId,
    kind: "collaboration", priority: 50, channelDeliveryId: deliveryId, text: "Question", source: { type: "session_channel", deliveryId } });
  f.mailbox.channelService = channels;
  channels.resolveDelegatedRecipient = async envelope => (await f.shadow.channelRecipient(envelope));
  (await f.mailbox.dispatchDecision(operation));
  assert.equal(f.store.getAgentTask(operation.operationId).sessionId, f.store.getLogicalSession(f.original.shadow_session_id).legacySessionId);
  const message = f.store.selectOne("SELECT * FROM session_mailbox_messages WHERE channel_delivery_id=?", [deliveryId]);
  assert.equal(message.recipient_session_id, f.original.shadow_session_id);
  assert.equal(channels.getDeliveryEnvelope(deliveryId).message.senderSessionId, child.id);
  assert.equal(channels.getDeliveryEnvelope(deliveryId).message.recipientSessionId, "session:parent");
});

test("desktop child lists include request and summary shadows under the same logical owner", async t => {
  const f = await fixture(t);
  const owner = "session:parent";
  const summary = f.open("summary", f.parent.id, { deferWorkerSessionProjection: true });
  const request = f.open("request", f.parent.id, { deferWorkerSessionProjection: true });
  f.store.db.run(`INSERT INTO coordination_shadow_sessions
    (main_session_id,parent_worker_session_id,shadow_session_id,state,scope_json,created_at,updated_at)
    VALUES (?,?,'logical:summary','ready','{}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`, [owner, f.parent.id]);
  f.store.db.run(`INSERT INTO coordination_requests
    (request_id,main_session_id,parent_worker_session_id,message_id,shadow_session_id,created_at,updated_at)
    VALUES ('req',?,?,'msg','logical:request',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`, [owner, f.parent.id]);
  const options = { includeCoordinationShadows: true };
  const rows = f.store.listSessions(options).filter(session => session.shadowOwnerSessionId === owner);
  assert.deepEqual(rows.map(session => session.id).sort(), [request.sessionId, summary.sessionId]);
  for (const row of rows) {
    assert.equal(f.store.listSessionPage({ ...options, sessionId: row.id }).items[0]?.sessionPurpose, "coordinationShadow");
    assert.equal(f.store.listSessionPage({ sessionId: row.id }).items.length, 0);
  }
});

test("coordination reads isolate ordinary workers from delegated and non-worker routes", async t => {
  const f = await restrictedFixture(t);
  const child = f.child("Visible_child"), meta = f.open("visible_child", child.id, {status:"running"});
  const summary = await f.shadow.ensure(f.parent.id);
  assert.notEqual(summary.shadow_session_id, f.parent.id);
  const shadow = f.store.getLogicalSession(summary.shadow_session_id);
  assert.equal(f.store.getSession(shadow.legacySessionId).workerSessionId, f.parent.id);
  const chat = "session:project-chat";
  f.store.createSession({ id: "provider:chat", title: "Chat", agentId: f.role.agentId, projectId: f.project.id,
    sessionKind: "projectChat", provider: "codex-app-server" });
  f.store.createLogicalSessionRoute({ logicalSessionId: chat, legacySessionId: "provider:chat", projectId: f.project.id,
    providerThreadId:"chat", providerId:"codex-app-server", boundCwd:"/tmp", sessionKind:"projectChat" });
  const reparent = id => f.store.db.run("UPDATE logical_sessions SET parent_logical_session_id=? WHERE logical_session_id=?",
    [f.parent.id, id]);
  assert.throws(() => reparent(chat), /SESSION_PARENT_KIND_INVALID/);
  assert.throws(() => reparent(shadow.logicalSessionId), /SESSION_PARENT_PROJECT_MISMATCH/);
  const { workerSessions } = await new Promise(resolve => {
    handleCollaborationHttpRequest({
      request: { method: "GET", headers: { "x-corptie-session-id": f.source.sessionId } },
      response: { writeHead() {}, end: body => resolve(JSON.parse(body)) },
      url: new URL("http://local/internal/collaboration/worker-sessions"),
      core: f.core, sessionCollaborationService: f.collaboration
    });
  });
  const children = workerSessions.filter(row => row.parentWorkerSessionId === f.parent.id);
  assert.deepEqual(children.map(row => row.id), [child.id]);
  assert.equal(children[0].ownershipRevision, f.store.getWorkerSession(child.id).ownership_revision);
  const visible = workerIncludingDeleted(f.store, child.id);
  assert.equal(visible.legacy_session_id, meta.sessionId);
  assert.equal(classifyWorkerSessionDeliveryParticipation(visible), "required");
  const {byWorkerSession} = readChildOutlineActivity(f.store.selectAll.bind(f.store), [f.parent.id]);
  assert.deepEqual([...byWorkerSession.keys()], [child.id]);
  for (const id of [chat, shadow.logicalSessionId]) {
    assert.equal(f.store.getWorkerSession(id), null);
    assert.equal(workerIncludingDeleted(f.store, id), null);
  }
  const read = new CoordinationReadService({store:projectWorkspaceTestStore(f.store),mailbox:f.mailbox});
  const execute = query => read.execute(f.reference(), f.parent.id, query);
  assert.deepEqual((await execute(readQuery("list_children"))).items.map(item => item.id), [child.id]);
  assert.deepEqual((await execute(readQuery("list_sessions", {workerSessionId:child.id}))).items.map(item => item.id), [meta.sessionId]);
  for (const sessionId of [shadow.logicalSessionId, shadow.legacySessionId, chat]) {
    await assert.rejects(execute(readQuery("read_messages", {sessionId})), {code:"COORDINATION_READ_OUTSIDE_SCOPE"});
  }
  await assert.rejects(read.execute({...f.reference(),logicalSessionId:shadow.logicalSessionId}, f.parent.id,
    readQuery("list_children")), {code:"COORDINATION_READ_SCOPE_INVALID"});
});

test("headless startup consumes three distinct child dispatches with one batch refresh", { timeout: 20000 }, async t => {
  const f = await fixture(t);
  const port = projectWorkspaceTestStore(f.store);
  const batch = await f.coordinator.acceptDispatch(f.source, { items: ["one","two","three"].map(key => f.item(key)) });
  const pending = kind => port.readPendingCoordinationEffects({ kinds: [kind] });
  const ids = batch.dispatches.map(row => row.dispatchId).sort();
  assert.equal(new Set(ids).size, 3);
  assert.deepEqual((await pending("coordination.dispatch")).map(row => row.input.dispatchId).sort(), ids);
  assert.deepEqual((await pending("progress.refresh")).map(row => row.input.batchId), [batch.batchId]);
  const finished = Promise.withResolvers();
  const consumed = [];
  const dispatcher = await new CoordinationEffectDispatcher({
    store: port,
    handlers: {
      "coordination.dispatch": async ({dispatchId}) => {
        await f.coordinator.runDispatch(dispatchId);
        consumed.push(dispatchId);
        if (consumed.length === ids.length) finished.resolve();
      }
    },
    onError: error => finished.reject(error)
  }).start();
  try { await finished.promise; }
  finally { await dispatcher.close(); }
  assert.deepEqual(consumed.sort(), ids);
  assert.deepEqual(await pending("coordination.dispatch"), []);
  assert.equal(new Set(f.starts.map(command => command.workerSessionId)).size, 3);
  const rows = await Promise.all(ids.map(id => f.coordinator.get(id)));
  assert.ok(rows.every(row => row.operation_id && row.target_worker_session_id));
  assert.equal(new Set(rows.map(row => row.operation_id)).size, 3);
  assert.equal((await f.coordinator.progress.refresh(batch.batchId)).total, 3);
});

test("rechecking an unchanged preparation preserves timestamps, notifications and authority", async t => {
  const f = await fixture(t), port = projectWorkspaceTestStore(f.store);
  const {dispatches:[{dispatchId}]} = await f.coordinator.acceptDispatch(f.source, {items:[f.item("recheck")]});
  const prepare = () => port.command("prepareCoordinationDispatchExecution", [dispatchId]);
  const first = await prepare();
  assert.equal(first.row.status, "preparing");
  const [refresh] = await port.readPendingCoordinationEffects({kinds:["progress.refresh"]});
  const claim = await port.claimCoordinationEffect(refresh.effectId);
  await port.settleCoordinationEffect(refresh.effectId, {claimId:claim.claimId, outcome:"completed"});
  const stamp = "2026-01-01T00:00:00.000Z";
  f.store.db.run("UPDATE session_coordination_dispatches SET updated_at=? WHERE dispatch_id=?", [stamp,dispatchId]);
  const again = await prepare();
  assert.equal(again.row.updated_at, stamp);
  assert.equal(again.expectedSourceBindingId, first.expectedSourceBindingId);
  assert.equal(Object.hasOwn(again,"scope"), false);
  assert.deepEqual(await port.readPendingCoordinationEffects({kinds:["progress.refresh"]}), []);
  f.store.db.run("UPDATE session_coordination_dispatches SET error_code='BUSY',error_message='wait' WHERE dispatch_id=?", [dispatchId]);
  const cleared = await prepare();
  assert.equal(cleared.row.error_code, null);
  assert.equal(cleared.row.error_message, null);
  assert.equal((await port.readPendingCoordinationEffects({kinds:["progress.refresh"]})).length, 1);
  await assert.rejects(port.command("commitCoordinationDispatchExecution", [dispatchId, {
    expectedSourceBindingId:"stale"
  }]), {code:"STALE_SESSION_ROUTE"});
  assert.equal(f.starts.length, 0);
});

test("an unqueued child only needs one prepare command and still validates its creation on commit", async t => {
  const f = await fixture(t);
  const {dispatches:[{dispatchId}]} = await f.coordinator.acceptDispatch(f.source, {items:[f.item("single")]});
  await f.coordinator.runDispatch(dispatchId);
  assert.equal(f.starts.length, 1);
  const count = method => f.store.selectOne("SELECT count(*) n FROM store_write_receipts WHERE method=?", [method]).n;
  assert.equal(count("prepareCoordinationDispatchExecution"), 1);
  assert.equal(count("commitCoordinationDispatchExecution"), 1);
});

test("a queued sibling rechecks admission after the preceding creation finishes", async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const queued = Promise.withResolvers();
  const prepared = [];
  const store = {
    query() { assert.fail("unexpected query"); },
    async command(method, [id]) {
      if (method === "commitCoordinationDispatchExecution") return id;
      assert.equal(method, "prepareCoordinationDispatchExecution");
      if (id === "second" && prepared.includes(id)) {
        prepared.push(id);
        return null; // Cancelled while the first creation was in flight.
      }
      prepared.push(id);
      if (id === "second") queued.resolve();
      return {mode:"create", row:{parent_worker_session_id:"parent", dispatch_id:id},
        metadata:{sessionId:"parent"}, request:{creation:{roleId:"role"}}, runtime:{providerId:"codex-app-server"}};
    }
  };
  const created = [];
  const coordinator = new TaskCoordinationService({store, collaboration:{
    async createWorkerSessionAndSession(metadata) {
      created.push(metadata.coordinationDispatchId);
      started.resolve();
      await release.promise;
      return {task:{id:"child"}};
    }
  }});
  const first = coordinator.execute("first");
  await started.promise;
  const second = coordinator.execute("second");
  await queued.promise;
  release.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(prepared, ["first","second","second"]);
  assert.deepEqual(created, ["first"]);
});

test("an admitted creation cannot be committed against another child of the same parent", async t => {
  const f = await fixture(t), port = projectWorkspaceTestStore(f.store);
  const sibling = f.child("Sibling");
  f.open("sibling", sibling.id);
  const {dispatches:[{dispatchId}]} = await f.coordinator.acceptDispatch(f.source, {items:[f.item("exact-child")]});
  const prepared = await port.command("prepareCoordinationDispatchExecution", [dispatchId]);
  await assert.rejects(port.command("commitCoordinationDispatchExecution", [dispatchId, {
    expectedSourceBindingId: prepared.expectedSourceBindingId, targetWorkerSessionId: sibling.id
  }]), {code:"COORDINATION_TARGET_CHANGED"});
  assert.equal((await f.coordinator.get(dispatchId)).target_worker_session_id, null);
  assert.equal(f.store.listAgentTasksForSession(sibling.id).length, 0);
});

test("shadow creation is singleflight, preserves the interactive binding and publishes without waking it", async t => {
  for (const providerId of ["codex-app-server", "claude-sdk", "openclacky"]) await t.test(providerId, async t => {
    const f = await fixture(t, providerId);
    f.store.db.run("UPDATE logical_sessions SET legacy_session_id=?,coordination_enabled=1 WHERE session_kind='worker' AND logical_session_id=?", [f.source.sessionId, f.parent.id]);
    let creations = 0;
    const shadows = new ShadowSessionService({ store: projectWorkspaceTestStore(f.store),
      createSession: async (provider, input) => {
        assert.equal(provider, providerId); assert.equal(input.sessionKind, "worker"); creations++;
        const meta = f.open("shadow", f.parent.id, { deferWorkerSessionProjection: true });
        return f.store.getSession(meta.sessionId);
      } });
    const [first, second] = await Promise.all([(await shadows.ensure("session:parent")), (await shadows.ensure("session:parent"))]);
    assert.equal(creations, 1); assert.equal(first.shadow_session_id, second.shadow_session_id);
    assert.equal(f.store.getWorkerSession(f.parent.id).legacy_session_id, f.source.sessionId);
    assert.equal(f.store.assertLogicalProjectSessionBinding(first.shadow_session_id).workerSessionId, f.parent.id);
    assert.ok(!f.store.listSessions().some(session => session.id === first.shadow_session_id));
    const before = f.store.getSession(f.source.sessionId).status;
    const report = (await shadows.publish({ shadowId: first.shadow_session_id, turnId: "review-one", revision: 0, body: "已完成技术核对，准备交付。" }));
    assert.equal((await shadows.publish({ shadowId: first.shadow_session_id, turnId: "review-one", revision: 0, body: "已完成技术核对，准备交付。" })).report_id, report.report_id);
    assert.equal(committedProductEvents(f.store).filter(([type]) => type === "SessionCoordinationMilestone").length, 1);
    assert.equal(f.store.getSession(f.source.sessionId).status, before);
    assert.equal(f.store.listAgentTasksForSession(f.source.sessionId).length, 0);
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM session_mailbox_messages").count, 0);
    (await shadows.revise("session:parent"));
    (await assert.rejects(async () => (await shadows.publish({ shadowId: first.shadow_session_id, turnId: "stale-review", revision: 0, body: "旧结论" })), { code: "SHADOW_REQUIREMENT_CHANGED" }));
    (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: false }));
    assert.equal((await shadows.assertDelegate(first.shadow_session_id)).main_session_id, "session:parent");
  });
});

test("reenabling coordination recovers an unqueued shadow request exactly once", async t => {
  const f = await fixture(t);
  f.store.db.run("UPDATE logical_sessions SET legacy_session_id=?,coordination_enabled=1 WHERE session_kind='worker' AND logical_session_id=?", [f.source.sessionId, f.parent.id]);
  const shadow = new ShadowSessionService({ store: projectWorkspaceTestStore(f.store),
    createSession: async () => f.store.getSession(f.open("resumed_shadow", f.parent.id, { deferWorkerSessionProjection: true }).sessionId) });
  f.coordinator.shadow = shadow;
  (await shadow.reserve("session:parent"));
  f.store.db.run(`INSERT INTO coordination_shadow_requests
    (request_id,main_session_id,source_turn_id,body,source_json,created_at) VALUES(?,?,?,?,?,?)`,
    ["request:resume", "session:parent", "turn:cleanup", "清理已完成子任务", "{}", new Date().toISOString()]);
  (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: false }));
  (await f.coordinator.activateShadow(f.parent.id));
  await f.drainEffects();
  assert.ok((await shadow.forMain("session:parent")).shadow_session_id);
  (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: true }));
  (await f.coordinator.activateShadow(f.parent.id));
  await f.drainEffects();
  const request = f.store.selectOne("SELECT * FROM coordination_shadow_requests WHERE request_id=?", ["request:resume"]);
  assert.ok(request.mailbox_message_id);
  (await f.coordinator.activateShadow(f.parent.id));
  await f.drainEffects();
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM session_mailbox_messages WHERE source_id=?", ["request:resume"]).count, 1);
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM session_mailbox_messages WHERE recipient_session_id=?", ["session:parent"]).count, 0);
});

test("shadow delegation rejects an unrelated child and preserves original channel identities", async t => {
  const f = await fixture(t);
  f.store.db.run("UPDATE logical_sessions SET legacy_session_id=?,coordination_enabled=1 WHERE session_kind='worker' AND logical_session_id=?", [f.source.sessionId, f.parent.id]);
  const shadows = new ShadowSessionService({ store: projectWorkspaceTestStore(f.store), createSession: async () => f.store.getSession(f.open("shadow_route", f.parent.id, { deferWorkerSessionProjection: true }).sessionId) });
  const delegate = await shadows.ensure("session:parent");
  const child = f.child("Delegated_child"); f.open("delegated_child", child.id);
  const envelope = { message: { recipientSessionId: "session:parent", senderSessionId: child.id } };
  assert.equal((await shadows.channelRecipient(envelope)), delegate.shadow_session_id);
  assert.equal(envelope.message.recipientSessionId, "session:parent");
  const other = f.store.createWorkerSession({ projectId: f.project.id, title: "Independent", mainAgentId: f.role.agentId });
  f.open("independent", other.id);
  assert.equal((await shadows.channelRecipient({ message: { ...envelope.message, senderSessionId: other.id } })), null);
  const report = (await shadows.publish({ shadowId: delegate.shadow_session_id, turnId: "review", revision: 0, body: "核对结果" }));
  await assert.rejects((shadows.deliver({ shadowId: delegate.shadow_session_id, workerSessionId: other.id, reportId: report.report_id, evidence: ["unknown"] })), { code: "SHADOW_CHILD_OUTSIDE_SCOPE" });
  await assert.rejects((shadows.deliver({ shadowId: delegate.shadow_session_id, workerSessionId: child.id, reportId: report.report_id, evidence: ["unknown"] })), { code: "SHADOW_REVIEW_EVIDENCE_INVALID" });
});

test("child reclamation erases transcript payloads and its recovery record while retaining the parent report", async t => {
  const f = await fixture(t);
  const child = f.child("Reclaim_child"), childMeta = f.open("reclaim_child", child.id);
  const summary = await f.shadow.ensure(f.parent.id);
  const summaryId = f.store.getLogicalSession(summary.shadow_session_id).legacySessionId;
  historyItem(f, summaryId, "summary-review", "review kept by parent");
  historyItem(f, childMeta.sessionId, "child-private", "private child transcript");
  historyItem(f, f.source.sessionId, "parent-result", "independent final result");
  f.store.enqueueAgentTask({ operationId: "reclaimed-project", sessionId: childMeta.sessionId, agentId: f.role.agentId,
    kind: "user", priority: 50, text: "private tool instruction", source: { private: "payload" } });
  const now = new Date().toISOString();
  f.store.db.run("INSERT INTO session_events(event_id,session_id,sequence,type,payload_json,created_at) VALUES(?,?,1,'agent.reply',?,?)",
    ["private-event", childMeta.sessionId, JSON.stringify({ text: "private transcript event" }), now]);
  f.store.db.run(`INSERT INTO coordination_shadow_reclamation
    (worker_session_id,main_session_id,shadow_session_id,report_id,phase,recovery_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`,
    [child.id, f.parent.id, summary.shadow_session_id, "parent-result", "delivery", "{}", now, now]);
  const removed = [];
  const reclamation = new ChildTaskReclamationService({ store: projectWorkspaceTestStore(f.store), resources: { reclaimDeletedWorkerSession: async id => removed.push(id) } });
  await assert.rejects((reclamation.reclaim(child.id)), { code: "CHILD_RECLAMATION_NOT_READY" });
  f.store.deleteSession(childMeta.sessionId);
  f.store.markWorkerSessionDeletion(child.id, "deleting");
  f.store.finalizeWorkerSessionDeletion(child.id);
  await reclamation.reclaim(child.id);
  assert.deepEqual(removed, [child.id]);
  assert.equal(f.store.getWorkerSession(child.id), null);
  assert.equal(workerIncludingDeleted(f.store, child.id).deletion_status, "deleted");
  const reclaimed = f.store.getAgentTask("reclaimed-project");
  assert.equal(reclaimed.text, "");
  assert.deepEqual(reclaimed.source, {});
  assert.equal(f.store.getSessionItem(childMeta.sessionId, "child-private"), null);
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_events WHERE session_id=?", [childMeta.sessionId]).n, 0);
  assert.equal(f.store.getSessionItem(f.source.sessionId, "parent-result").text, "independent final result");
  assert.equal(f.store.getSessionItem(summaryId, "summary-review").text, "review kept by parent");
  assert.equal(f.store.selectOne("SELECT 1 FROM coordination_shadow_reclamation WHERE worker_session_id=?", [child.id]), null);
  await reclamation.reclaim(child.id);
  assert.equal(removed.length, 1);
});
test("repository dispatch records remain valid in native Task detail on every Provider", async t => {
  for (const provider of ["codex-app-server", "claude-sdk", "openclacky"]) await t.test(provider, async t => {
    const f = await fixture(t, provider);
    const receipt = (await f.coordinator.acceptDispatch(f.source, { items: [f.item("detail-contract")] }));
    const id = receipt.dispatches[0].dispatchId;
    for (const errorMessage of [null, "会话正忙，等待派发"]) {
      (await f.coordinator.update(id, { status: errorMessage ? "waiting_dispatch" : "accepted", error_message: errorMessage }));
      const task = { ...f.store.getWorkerSession(f.parent.id), coordinationDispatches: f.store.listWorkerSessionCoordinationDispatches(f.parent.id) };
      const document = projectNativeBusinessDocument({ session: f.store.getSession(f.source.sessionId),
        logicalSessionId: "session:parent", task }, {}, "repository-dispatch");
      assert.equal(document.cards.find(card => card.kind === "taskInfo").data.coordinationDispatches[0].errorMessage, errorMessage);
    }
  });
});
async function restrictedFixture(t, providerId = "codex-app-server", supported = true, turnOptions = {}) {
  const f = await fixture(t, providerId, turnOptions.durableStore);
  (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: true }));
  const route = () => f.store.getLogicalSessionByLegacySessionId(f.source.sessionId);
  const reference = () => ({ sessionId: f.source.sessionId, logicalSessionId: route().logicalSessionId,
    bindingId: route().activeBinding.bindingId, routingVersion: route().routingVersion,
    providerId, providerSessionId: route().activeBinding.providerSessionId, metadata: { session: f.store.getSession(f.source.sessionId) } });
  let output = { kind: "discussion", reply: "讨论答复", items: [] }, run = null;
  const requests = [], terminals = coordinationTerminalView(f.store), events = coordinationEventView(f.store);
  const registry = { supports: () => supported, get: () => ({ descriptor: { metadata: { backgroundExecutionPolicies: supported ? ["no-tools"] : [] } } }),
    invoke: () => { throw new Error("Unrestricted Provider execution must never be invoked"); } };
  const turns = new CoordinationTurnService({ ...turnOptions, store: projectWorkspaceTestStore(f.store), registry, resolveReference: reference, dispatch: f.coordinator,
    planner: { run: async input => { input.onStart?.(); (await requests.push(input)); if (run) return run(input); return { text: JSON.stringify(output) }; } },
    emitEvent: (type, payload) => events.push({ type, payload }), onTerminal: entry => terminals.push(entry) });
  const application = new SessionApplicationService({ registry, resolveSessionReference: reference, coordinationTurns: turns,
    toolHostService: { prepareSession: () => { throw new Error("Must not prepare ordinary tools"); } } });
  f.projectService.onCoordinationChanged = async workerSessionId => (await turns.policyChanged(workerSessionId));
  return { ...f, turns, application, reference, requests, terminals, events,
    output(value) { output = value; }, run(value) { run = value; },
    instruction: () => ({ kind: "dispatch", reply: "不能把这个当作已完成", items: [{ action: "create", workerSessionId: null,
      title: "实施修复", text: "执行开发并提供验证证据", agentId: f.role.agentId }] }) };
}
function invalidateParentBinding(f) {
  // A live worker retains its projection when its Provider binding is lost.
  assert.throws(() => f.store.db.run("UPDATE logical_sessions SET legacy_session_id=NULL WHERE logical_session_id=?",
    [f.parent.id]), /WORKER_SESSION_PROJECTION_IMMUTABLE/);
  f.store.db.run("UPDATE provider_thread_bindings SET state='invalid' WHERE logical_session_id=? AND state='active'",
    [f.parent.id]);
  assert.equal(f.store.db.getRowsModified(), 1);
  assert.equal(f.store.getWorkerSession(f.parent.id).legacy_session_id, f.source.sessionId);
}

async function fixture(t, providerId = "codex-app-server", durable = false, backendLayout = false) {
  const dir = await mkdtemp(join(tmpdir(), "coordination-"));
  const layout = backendLayout && resolveDataRootLayout(dir, "development");
  if (layout) await ensureDataRootLayout(layout);
  const store = new CorptieStore({ dataRoot: dir, dbPath: layout?.databasePath ?? join(dir,"state.sqlite"),
    configPath: layout?.configPath ?? join(dir, "config.json"), manageProcessEnvironment: false });
  await store.initialize({ resolveDataPath: false });
  store.testDefaultProviderId=providerId;
  let coordinator;
  t.after(async () => { await nextTick(); await Promise.all(coordinator?.running.values() ?? []); await store.close(); await rm(dir, { recursive: true, force: true }); });
  const core = new CollaborationCore(store), projectService = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
  const role = store.createAgent({ name: "Worker", role: "independentContributor" });
  const project = await projectService.createProject({ name: "Coordination" });
  const parent = store.createWorkerSession({ id: "session:parent", projectId: project.id, title: "Parent", mainAgentId: role.agentId });
  const open = (name, workerSessionId, options = {}) => {
    const id = options.deferWorkerSessionProjection ? `logical:${name}` : workerSessionId;
    const logicalSessionId = id;
    if (options.deferWorkerSessionProjection) {
      store.createOwnedSession({ logicalSessionId, title: name, agentId: role.agentId,
        sessionKind: "worker", providerId, projectId: project.id });
      if (options.status) store.upsertSession({ ...store.getSession(id), status: options.status });
    } else {
      store.createSession({ id, agentId: role.agentId, title: name, provider: providerId, projectId: project.id,
        logicalSessionId, workerSessionId, sessionKind: "worker", ...options });
    }
    store.createLogicalSessionRoute({ logicalSessionId, legacySessionId: id,
      providerThreadId: name, providerSessionId: `provider:${name}`, providerId, boundCwd: "/tmp", sessionName: name,
      sessionKind: "worker", projectId: project.id });
    // Mirror the host's commitCreatedSessionReservation hook. Projection
    // ownership is derived from the delegation, never a second parent route.
    if (options.deferWorkerSessionProjection) {
      store.db.run("UPDATE coordination_shadow_sessions SET shadow_session_id=? WHERE main_session_id=? AND parent_worker_session_id=?",
        [logicalSessionId, workerSessionId, workerSessionId]);
    }
    core.bindSession({ agentId: role.agentId, sessionId: id });
    return { sessionId: id, providerBindingId: store.getLogicalSessionByLegacySessionId(id).activeBinding.bindingId };
  };
  const source = open("parent", parent.id);
  let unblock = null, failure = null, onStart = null;
  const starts = [], proofs = new Map();
  const starter = {
    async start(command) {
      starts.push(command);
      onStart?.();
      if (unblock) await unblock;
      if (failure) throw Object.assign(new Error("prepare failed"), { code: failure });
      const meta = open(`child${starts.length}`, command.workerSessionId);
      store.setWorkerSessionCreationState(command.workerSessionId, "ready");
      const proof = seedCoordinationStartupReceipt(store,{workerSessionId:command.workerSessionId,sessionId:meta.sessionId,sourceSessionId:command.sourceSessionId,idempotencyKey:command.idempotencyKey});
      proofs.set(store.getLogicalSessionByLegacySessionId(meta.sessionId).logicalSessionId, proof);
      return proof;
    }, getSessionBinding(id) { return proofs.get(id); }
  };
  const collaboration = createSessionCollaborationComposition({ store:projectWorkspaceTestStore(store), projectService, collaborationCore: core,
    getProjectSessionStartApplicationService: () => starter, defaultProviderId: providerId });
  const mailbox = new AsyncSessionMailboxService({ store:projectWorkspaceTestStore(store) });
  let shadowNumber=0;
  const shadow=new ShadowSessionService({store:projectWorkspaceTestStore(store),
    createSession:async()=>store.getSession(open(`fixture_shadow_${++shadowNumber}`,parent.id,{deferWorkerSessionProjection:true,status:'idle'}).sessionId),
    deleteSession:async id=>store.deleteSession(id)});
  coordinator = new TaskCoordinationService({ store:projectWorkspaceTestStore(store), collaboration, mailbox,shadow });
  collaboration.taskCoordinationService = coordinator;
  const item = (key = "one") => ({ action: "create", text: "Execute this isolated instruction", idempotencyKey: key,
    creation: { title: `Child_${key}`, roleId: role.agentId } });
  const child = title => store.createWorkerSession({ projectId: project.id, title, mainAgentId: role.agentId, parentWorkerSessionId: parent.id }, {},
    { expectedParentResourceVersion: store.getWorkerSession(parent.id).ownership_revision });
  let eventCursor=0;
  const drainEvents=async()=>{
    const events=committedProductEvents(store);
    for(const [type,payload] of events.slice(eventCursor)){eventCursor++;await coordinator.onRuntimeEvent(type,payload);}
  };
  const drainEffects=()=>drainCoordinationTestEffects(projectWorkspaceTestStore(store),{
    'coordination.dispatch':({dispatchId})=>coordinator.runDispatch(dispatchId),
    'coordination.reports':()=>coordinator.flushReports(),
    'runtime.work_event':async({type,work})=>coordinator.onRuntimeEvent(type,{task:work}),
    'shadow.recover':({mainId})=>coordinator.shadow.requestRecovery(mainId),
    'shadow.requests':({mainId,cursor})=>coordinator.shadow.recoverRequests(mailbox,mainId,cursor),
    'shadow.deliver_child':({workerSessionId})=>coordinator.shadow.deliverChild?.(workerSessionId)
  });
  return { store, role, core, projectService, parent, project, source, open, starts, starter, collaboration, mailbox, coordinator, item, child,shadow,drainEffects,drainEvents,
    hold(promise, started) { unblock = promise; onStart = started; }, fail(code) { failure = code; } };
}

test("replacement interrupts only the original child turn after admission and never on replay", async t => {
  const f = await fixture(t);
  const [first] = (await f.coordinator.acceptDispatch(f.source, {items:[f.item("base")]})).dispatches;
  await f.coordinator.runDispatch(first.dispatchId);
  const row = await f.coordinator.get(first.dispatchId);
  const workerSessionId = row.target_worker_session_id;
  const work = f.store.updateAgentTask(row.operation_id,{status:"running",targetTurnId:"turn:old"});
  const calls = [];
  f.coordinator.interrupt = async (sessionId, source, options) => {
    calls.push([sessionId,options.expectedTurnId,options.reason]);
  };
  const send = (key,interruptRunning) => f.coordinator.acceptDispatch(f.source,
    {items:[{action:"send",workerSessionId,text:"replace",idempotencyKey:key,interruptRunning}]});
  await send("ordinary",false);
  assert.deepEqual(calls,[]);
  const sent = await send("replacement",true);
  assert.ok(sent.dispatches[0].mailboxMessageId);
  assert.equal(sent.interruption.status,"acknowledged");
  await send("replacement",true);
  assert.deepEqual(calls,[[work.sessionId,"turn:old","child_instruction_replaced"]]);
  f.coordinator.interrupt = async () => { throw Object.assign(new Error(),{code:"SESSION_INTERRUPT_TARGET_CHANGED"}); };
  const changed = await send("changed",true);
  assert.equal(changed.interruption.status,"not_confirmed");
  assert.ok(changed.dispatches[0].mailboxMessageId);
});

test("dependent creation survives recovery and starts once only on matching parent delivery", async t => {
  const f = await fixture(t);
  const child = f.child("BaseProbe");
  const input = {items:[{...f.item("dependent"),afterDeliveryOf:child.id}]};
  const [wait] = (await f.coordinator.acceptDispatch(f.source,input)).dispatches;
  assert.equal(wait.errorCode,"WAITING_CHILD_DELIVERY");
  assert.equal(wait.targetWorkerSessionId,null);
  await f.coordinator.recover();
  await f.coordinator.retryDispatch(f.source,wait.dispatchId);
  await f.coordinator.runDispatch(wait.dispatchId);
  assert.equal((await f.coordinator.get(wait.dispatchId)).status,"waiting_dispatch");
  const port = projectWorkspaceTestStore(f.store);
  const deliver = async workerSessionId => {
    const op = await f.coordinator.deliverChild(f.source,{workerSessionId,requestKey:"deliver"});
    const claimed = await port.command("childDeliveryClaimOperation",[await port.query("childDeliveryGetOperation",[op.operationId])]);
    await port.command("childDeliveryAdvance",[claimed,{state:"completed",phase:"completed"}]);
  };
  await deliver(f.child("Unrelated").id);
  assert.equal((await f.coordinator.get(wait.dispatchId)).status,"waiting_dispatch");
  await deliver(child.id);
  assert.equal((await f.coordinator.get(wait.dispatchId)).status,"accepted");
  await f.coordinator.runDispatch(wait.dispatchId);
  const created = await f.coordinator.get(wait.dispatchId);
  assert.ok(created.target_worker_session_id);
  assert.equal((await f.coordinator.acceptDispatch(f.source,input)).dispatches[0].targetWorkerSessionId,created.target_worker_session_id);
  assert.equal(f.starts.length,1);
  await assert.rejects(f.coordinator.acceptDispatch(f.source,{items:[{...f.item("bad"),afterDeliveryOf:f.parent.id}]}),{code:"TASK_PARENT_OUTSIDE_SCOPE"});
});

async function finishWithDependentDelivery(f, policy = {}) {
  const [base] = (await f.coordinator.acceptDispatch(f.source,{items:[{...f.item("base"),...policy}]})).dispatches;
  await f.coordinator.runDispatch(base.dispatchId);
  const row = await f.coordinator.get(base.dispatchId);
  const child = f.store.getLogicalSession(row.target_worker_session_id);
  const [dependent] = (await f.coordinator.acceptDispatch(f.source,{items:[
    {...f.item("dependent"),afterDeliveryOf:child.logicalSessionId}
  ]})).dispatches;
  const delivery = await f.coordinator.deliverChild(
    {sessionId:child.legacySessionId,providerBindingId:child.activeBinding.bindingId},
    {workerSessionId:child.logicalSessionId,requestKey:"self"});
  const work = f.store.updateAgentTask(row.operation_id,{status:"completed",targetTurnId:"turn:base"});
  historyItem(f,work.sessionId,"base","Result pending delivery");
  await f.coordinator.onRuntimeEvent("AgentWorkCompleted",{task:work});
  await f.drainEffects();
  const port = projectWorkspaceTestStore(f.store);
  const claim = await port.command("childDeliveryClaimOperation",[
    await port.query("childDeliveryGetOperation",[delivery.operationId])
  ]);
  return {baseId:base.dispatchId,dependentId:dependent.dispatchId,claim,port};
}

test("a retained delivery owns the dependency until completion without another shadow turn",async t=>{
  const f = await recoveryFixture(t);
  const {baseId,dependentId,claim,port}=await finishWithDependentDelivery(f);
  const waiting=await port.command("childDeliveryAdvance",[claim,{state:"waiting",errorCode:"CHILD_DELIVERY_GIT_RUNNING"}]);
  await f.coordinator.flushReports();
  assert.equal((await f.coordinator.get(baseId)).report_message_id,null);
  assert.equal((await f.coordinator.get(dependentId)).error_code,"WAITING_CHILD_DELIVERY");
  assert.ok(f.store.hasSessionEvent(`child-result:${baseId}:${(await f.coordinator.get(baseId)).report_generation}:reported`));
  await port.command("childDeliveryAdvance",[waiting,{state:"completed",phase:"completed",errorCode:null}]);
  await f.drainEvents();
  await f.drainEffects();
  const report = (await f.coordinator.get(baseId)).report_message_id;
  const mail = await f.mailbox.raw(f.original.shadow_session_id, report);
  assert.equal(mail.intent,"acknowledgement");
  assert.equal(mail.operation_id,null);
  assert.equal(JSON.parse(mail.authorization_json).purpose,"child_result_receipt");
  assert.ok((await f.coordinator.get(dependentId)).target_worker_session_id);
  assert.equal(f.starts.length,2);
  await f.coordinator.flushReports();
  assert.equal((await f.coordinator.get(baseId)).report_message_id,report);
});

for (const [state,errorCode] of [["blocked","CHILD_DELIVERY_FAILED"],["waiting","CHILD_DELIVERY_CONFLICT_DECISION"]]) {
  test(`a deferred result alerts the shadow once on ${errorCode} without releasing the dependent`,async t=>{
    const f=await recoveryFixture(t);
    const {baseId,dependentId,claim,port}=await finishWithDependentDelivery(f);
    assert.equal((await f.coordinator.get(baseId)).report_message_id,null);
    await port.command("childDeliveryAdvance",[claim,{state,errorCode,errorMessage:"Delivery needs attention"}]);
    await f.drainEvents();
    await f.drainEffects();
    const report=(await f.coordinator.get(baseId)).report_message_id;
    const mail=await f.mailbox.raw(f.original.shadow_session_id,report);
    assert.equal(mail.intent,"response_required");
    assert.equal(JSON.parse(mail.authorization_json).purpose,"shadow_report");
    await f.coordinator.flushReports();
    assert.equal((await f.coordinator.get(baseId)).report_message_id,report);
    assert.equal((await f.coordinator.get(dependentId)).error_code,"WAITING_CHILD_DELIVERY");
  });
}

test("a retained delivery predating the work cannot cover the new result",async t=>{
  const f=await recoveryFixture(t);
  const {baseId,claim}=await finishWithDependentDelivery(f);
  f.store.db.run("UPDATE child_session_delivery_operations SET created_at='2001-01-01' WHERE operation_id=?",[claim.operationId]);
  await f.coordinator.flushReports();
  const row=await f.coordinator.get(baseId);
  assert.equal((await f.mailbox.raw(f.original.shadow_session_id,row.report_message_id)).intent,"response_required");
});

test("an existing retained delivery cannot silence explicit review or signoff",async t=>{
  for(const policy of [{closeoutMode:"model_review",reviewCriteria:"Check scope"},{closeoutMode:"user_signoff"}]) {
    const f=await recoveryFixture(t);
    const {baseId,dependentId}=await finishWithDependentDelivery(f,policy);
    const row=await f.coordinator.get(baseId);
    if(policy.closeoutMode==="model_review") {
      assert.equal((await f.mailbox.raw(f.original.shadow_session_id,row.report_message_id)).intent,"response_required");
    } else assert.equal(row.error_code,"CHILD_SIGNOFF_REQUIRED");
    assert.equal((await f.coordinator.get(dependentId)).error_code,"WAITING_CHILD_DELIVERY");
  }
});

test("a pending amendment blocks an existing delivery until explicitly cancelled, then wakes one successor",async t=>{
  const f=await fixture(t),port=projectWorkspaceTestStore(f.store);
  const child=f.child("Login"), worker=f.open("login",child.id);
  const {operationId}=await f.coordinator.deliverChild(worker,{workerSessionId:child.id,requestKey:"base"});
  const claimed=await port.command("childDeliveryClaimOperation",[await port.query("childDeliveryGetOperation",[operationId])]);
  await f.coordinator.acceptDispatch(f.source,{items:[{action:"request_reclamation",workerSessionId:child.id,text:"close",idempotencyKey:"close"}]});
  const [send]=(await f.coordinator.acceptDispatch(f.source,{items:[
    {action:"send",workerSessionId:child.id,text:"amend",idempotencyKey:"amend"}
  ]})).dispatches;
  const row=await f.coordinator.get(send.dispatchId);
  assert.equal(row.error_code,"CHILD_RECLAMATION_IN_PROGRESS");
  f.store.db.run("UPDATE child_session_delivery_operations SET created_at='2001-01-01' WHERE operation_id=?",[operationId]);
  const [wait]=(await f.coordinator.acceptDispatch(f.source,{items:[{...f.item("next"),afterDeliveryOf:child.id}]})).dispatches;
  const pending=f.store.hierarchySummaries([f.parent.id]).get(f.parent.id).pendingChildren.find(item=>item.id===wait.dispatchId);
  assert.equal(pending.activity.phase,"delivery_dependency");
  assert.equal(pending.activity.deliveryTarget.logicalSessionId,child.id);
  await port.command("childDeliveryAdvance",[claimed,{state:"completed",phase:"completed"}]);
  assert.equal((await f.coordinator.get(wait.dispatchId)).status,"waiting_dispatch");
  const preview=await port.query("previewChildReclamationHistory",[f.parent.id,""]);
  assert.equal(preview.items[0].amendmentId,send.dispatchId);
  const cancel=updatedAt=>port.command("resolvePendingChildRequest",[f.parent.id,{action:"cancel_amendment",
    dispatchId:send.dispatchId,updatedAt},{type:"user",id:"user:local-macos"}]);
  await assert.rejects(cancel("stale"),{code:"CHILD_REQUEST_CHANGED"});
  assert.equal((await cancel(row.updated_at)).status,"cancelled");
  await assert.rejects(cancel(row.updated_at),{code:"CHILD_REQUEST_CHANGED"});
  assert.equal((await f.coordinator.get(wait.dispatchId)).status,"accepted");
  await f.coordinator.runDispatch(wait.dispatchId);
  await f.coordinator.recover();
  assert.equal(f.starts.length,1);
});

test("child status reads show original delivery evidence without sending a new instruction",async t=>{
  const f=await restrictedFixture(t), port=projectWorkspaceTestStore(f.store);
  const read=new CoordinationReadService({store:port,mailbox:f.mailbox});
  const execute=query=>read.execute(f.reference(),f.parent.id,query);
  const child=f.child("Status"),worker=f.open("status",child.id);
  const {operationId}=await f.coordinator.deliverChild(worker,{workerSessionId:child.id,requestKey:"status"});
  const before=f.store.selectOne("SELECT count(*) n FROM session_coordination_dispatches").n;
  const result=await execute(readQuery("read_task",{workerSessionId:child.id}));
  assert.equal(result.task.delivery.operationId,operationId);
  assert.equal(result.task.delivery.phase,"code");
  assert.equal(result.task.delivery.gitJobId,null);
  assert.equal(f.store.selectOne("SELECT count(*) n FROM session_coordination_dispatches").n,before);
  f.fail("ERR_SQLITE_ERROR");
  const {dispatches:[create]}=await f.coordinator.acceptDispatch(f.source,{items:[f.item("empty_read")]});
  await f.coordinator.runDispatch(create.dispatchId);
  const children=await execute(readQuery("list_children"));
  assert.deepEqual(children.items.map(item=>item.id),[child.id]);
});

test("parent summary combines live batches and native receipts and ignores finished history",async t=>{
  const f=await fixture(t),port=projectWorkspaceTestStore(f.store);
  const summary=()=>f.store.hierarchySummaries([f.parent.id]).get(f.parent.id).reclamationBatch;
  for (const key of ["past","one","two"]) {
    const child=f.child("Child_"+key);
    await f.coordinator.acceptDispatch(f.source,{items:[{action:"request_reclamation",workerSessionId:child.id,text:"close",idempotencyKey:key}]});
    if (key==="past") f.store.db.run("UPDATE child_reclamation_receipts SET phase='completed',completed_at='done' WHERE worker_session_id=?",[child.id]);
  }
  assert.deepEqual(summary(),{completed:0,total:2});
  await port.command("requestNativeChildReclamation",[f.child("Native").id,{type:"user",id:"user:local-macos"}]);
  assert.deepEqual(summary(),{completed:0,total:3});
});

test("blocked child checklist prevents automatic reclamation on a final reply", async t => {
  const f = await fixture(t);
  const [first] = (await f.coordinator.acceptDispatch(f.source,{items:[{...f.item("waiting"),closeoutMode:"host_on_result"}]})).dispatches;
  await f.coordinator.runDispatch(first.dispatchId);
  const row = await f.coordinator.get(first.dispatchId);
  const work = f.store.updateAgentTask(row.operation_id,{status:"completed",targetTurnId:"turn:waiting"});
  const logical = f.store.getLogicalSessionByLegacySessionId(work.sessionId);
  const checklists = new ExecutionChecklistService({store:f.store});
  const context = {logicalSessionId:logical.logicalSessionId,turnId:"turn:waiting",bindingId:logical.activeBinding.bindingId};
  const plan = checklists.mutate(row.target_worker_session_id,{action:"create",operationId:"plan",expectedRevision:0,steps:[{text:"Wait for input"}]},context).checklist;
  const blocked=checklists.mutate(row.target_worker_session_id,{action:"status",operationId:"wait",expectedRevision:plan.revision,planId:plan.planId,itemId:plan.steps[0].stepId,status:"blocked",reason:"Waiting for delivery"},context).checklist;
  checklists.mutate(row.target_worker_session_id,{action:"close",operationId:"hide",expectedRevision:blocked.revision,planId:plan.planId},context);
  historyItem(f,work.sessionId,"waiting","Waiting for delivery");
  await f.coordinator.update(first.dispatchId,{status:"completed"});
  await f.coordinator.flushReports();
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM child_reclamation_receipts").n,0);
});

test("self delivery rejects a stale binding and ignores caller-supplied parent identity", async t => {
  const f = await fixture(t);
  const child = f.child("SelfDelivery");
  const worker = f.open("self", child.id);
  const input = {workerSessionId:child.id, requestKey:"self-delivery", parentWorkerSessionId:"session:unrelated"};
  await assert.rejects(f.coordinator.deliverChild({...worker,providerBindingId:"binding:stale"},input),
    {code:"STALE_SESSION_ROUTE"});
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM child_session_delivery_operations").n,0);
  const receipt = await f.coordinator.deliverChild(worker,input);
  assert.equal((await f.coordinator.deliverChild(worker,input)).operationId,receipt.operationId);
  const port = projectWorkspaceTestStore(f.store);
  const op = await port.query("childDeliveryGetOperation",[receipt.operationId]);
  assert.equal(op.parentWorkerSessionId,f.parent.id);
  assert.equal(op.workerSessionId,child.id);
  assert.deepEqual(op.actor,{type:"child_session",id:child.id});
  assert.equal(op.progress.purpose,"deliver_only");
  assert.equal(await port.query("childDeliveryAuthorizesCleanup",[child.id,op.operationId]),false);
  const other = f.store.createWorkerSession({projectId:f.project.id, title:"Other_parent", mainAgentId:f.role.agentId});
  f.store.db.run("UPDATE logical_sessions SET parent_logical_session_id=? WHERE logical_session_id=?", [other.id, child.id]);
  await assert.rejects(f.coordinator.deliverChild(worker,input), {code:"IDEMPOTENCY_CONFLICT"});
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM child_session_delivery_operations").n,1);
});

test("startup settles only the queued receipt of a proven failed and unsent child instruction", async t => {
  const f = await fixture(t);
  const child = f.child("Unsent");
  f.open("unsent",child.id);
  const {dispatches:[item]} = await f.coordinator.acceptDispatch(f.source,{items:[
    {action:"send",workerSessionId:child.id,text:"Follow up",idempotencyKey:"unsent"}
  ]});
  const row = await f.coordinator.get(item.dispatchId);
  const op = f.store.getAgentTask(row.operation_id);
  f.store.db.run(`UPDATE agent_operations SET status='failed',last_error='not sent',execution_evidence_json=?
    WHERE operation_id=?`,[JSON.stringify({restartRecovery:{state:"not_sent",code:"PROCESS_RESTART_NOT_DISPATCHED"}}),op.operationId]);
  const recover = () => reconcileStartupQueue(f.store,()=>assert.fail("must not replay failed work"));
  f.store.db.run("UPDATE message_deliveries SET pending_provider_turn_id='tentative' WHERE message_id=?",[op.operationId]);
  await recover();
  assert.equal(f.store.getMessageDelivery(op.source.deliveryId).status,"queued");
  f.store.db.run("UPDATE message_deliveries SET pending_provider_turn_id=NULL WHERE message_id=?",[op.operationId]);
  await recover();
  const receipt = f.store.getMessageDelivery(op.source.deliveryId);
  assert.equal(receipt.status,"failed");
  assert.equal(f.store.getSessionRuntimeBlocker(op.sessionId),null);
  assert.equal(f.store.getAgentTask(op.operationId).status,"failed");
  await recover();
  assert.deepEqual(f.store.getMessageDelivery(op.source.deliveryId),receipt);
});

for (const reclaim of [true,false]) test(`completion routes the queued instruction once (reclaim=${reclaim})`,async t=>{
  const f = await fixture(t), port = projectWorkspaceTestStore(f.store);
  const child = f.child("Saved");
  const worker = f.open("saved",child.id);
  const {dispatches:[item]} = await f.coordinator.acceptDispatch(f.source,{items:[
    {action:"send",workerSessionId:child.id,text:"Keep this request",idempotencyKey:"keep"}
  ]});
  const row = await f.coordinator.get(item.dispatchId);
  const {operationId} = await f.coordinator.deliverChild(worker,{workerSessionId:child.id,requestKey:"saved"});
  if (reclaim) await f.coordinator.acceptDispatch(f.source,{items:[
    {action:"request_reclamation",workerSessionId:child.id,text:"close",idempotencyKey:"close"}
  ]});
  const claimed = await port.command("childDeliveryClaimOperation",[await port.query("childDeliveryGetOperation",[operationId])]);
  const wakes=()=>f.store.selectOne(`SELECT count(*) n FROM coordination_effect_queue WHERE event_type='queue.wake'
    AND json_extract(payload_json,'$.input.operationId')=?`,[row.operation_id]).n;
  const before=wakes();
  for (let i=0;i<2;i++) await port.command("childDeliveryAdvance",[claimed,{state:"completed",phase:"completed"}]);
  assert.equal(wakes()-before,reclaim?0:1);
  assert.equal(f.store.getAgentTask(row.operation_id).status,reclaim?"cancelled":"queued");
  const receipt=f.store.selectOne("SELECT * FROM child_reclamation_receipts WHERE worker_session_id=?",[child.id]);
  if (reclaim) {
    assert.notEqual(receipt.operation_id,operationId);
    assert.equal(receipt.completed_at,null);
    const saved=await f.coordinator.get(item.dispatchId);
    assert.equal(saved.error_code,"CHILD_INSTRUCTION_NOT_SENT");
    assert.equal(JSON.parse(saved.request_json).text,"Keep this request");
  } else assert.ok(!receipt);
});

test("a child instruction held by delivery survives consecutive restarts under its original IDs", async t => {
  const f = await fixture(t);
  const child = f.child("Followup"), worker = f.open("followup", child.id);
  const [next] = (await f.coordinator.acceptDispatch(f.source,{items:[
    {action:"send",workerSessionId:child.id,text:"Next step",idempotencyKey:"followup"}
  ]})).dispatches;
  await f.coordinator.runDispatch(next.dispatchId);
  const row = await f.coordinator.get(next.dispatchId);
  const op = f.store.getAgentTask(row.operation_id);
  f.store.updateAgentTask(op.operationId,{source:{...op.source,dispatchBlock:{code:"CHILD_DELIVERY_IN_PROGRESS",kind:"waiting"}}});
  const delivery = await f.coordinator.deliverChild(worker,{workerSessionId:child.id,requestKey:"first"});
  const port = projectWorkspaceTestStore(f.store);
  const checkIdle = async () => port.query("childDeliveryAssertDeliveryIdle",[
    await port.query("childDeliveryGetOperation",[delivery.operationId])
  ]);
  for (let boot=0;boot<2;boot++) {
    const ids = [];
    await reconcileStartupQueue(f.store, (_,id)=>ids.push(id));
    assert.deepEqual(ids,[op.operationId]);
    assert.equal(f.store.getAgentTask(op.operationId).status,"queued");
    assert.equal(f.store.getMessageDelivery(op.source.deliveryId).status,"queued");
    assert.equal(f.store.records.sessionMailbox.byId(row.mailbox_message_id).disposition,"pending");
    await checkIdle();
  }
  // Even without a confirmed Provider turn, a tentative receipt forbids both
  // automatic replay and delivery past this instruction.
  f.store.db.run("UPDATE message_deliveries SET pending_provider_turn_id='pending' WHERE delivery_id=?",[op.source.deliveryId]);
  await reconcileStartupQueue(f.store, () => assert.fail("a tentative receipt cannot be replayed"));
  assert.equal(f.store.getAgentTask(op.operationId).executionEvidence.restartRecovery.state,"awaiting_provider_receipt");
  assert.equal(f.store.records.sessionMailbox.byId(row.mailbox_message_id).disposition,"pending");
  await assert.rejects(checkIdle(),{code:"TASK_HIERARCHY_BUSY"});
  const current=await port.query("childDeliveryGetOperation",[delivery.operationId]);
  const claimed=await port.command("childDeliveryClaimOperation",[current]);
  await port.command("childDeliveryPark",[claimed,{errorCode:"TASK_HIERARCHY_BUSY"},{condition:"session_idle"}]);
  const status=await port.query("readChildDeliveryWorkerSessionStatus",[child.id]);
  assert.equal(status.operation.messageBlocker.messageId,op.operationId);
  const activity=f.store.hierarchySummaries([child.id]).get(child.id).activity;
  assert.equal(activity.phase,"message_delivery");
  assert.equal(activity.deliveryTarget.logicalSessionId,child.id);
});

for (const claimed of [false,true]) test(`retiring unsent mailbox work settles the delivery and mailbox atomically (claimed=${claimed})`, async t => {
  const f = await fixture(t);
  const [first] = (await f.coordinator.acceptDispatch(f.source,{items:[f.item("retired")]})).dispatches;
  await f.coordinator.runDispatch(first.dispatchId);
  const row = await f.coordinator.get(first.dispatchId);
  if (claimed) assert.ok(f.store.claimAgentTask(row.operation_id));
  const op = f.store.getAgentTask(row.operation_id);
  f.store.updateAgentTask(op.operationId,{source:{...op.source,dispatchBlock:{kind:"rejected",code:"RECIPIENT_SESSION_NOT_FOUND"}}});
  const state = () => [f.store.getAgentTask(op.operationId).status, f.store.getMessageDelivery(op.source.deliveryId).status,
    f.store.records.sessionMailbox.byId(row.mailbox_message_id).disposition];
  f.store.db.run(`CREATE TEMP TRIGGER abort_retirement BEFORE UPDATE OF disposition ON session_mailbox_messages
    BEGIN SELECT RAISE(ABORT,'test retirement failure'); END`);
  assert.throws(()=>f.store.reconcileInterruptedSessionExecutionAtStartup(), /test retirement failure/);
  assert.deepEqual(state(),[claimed ? "running" : "queued","queued","pending"]);
  f.store.db.run("DROP TRIGGER abort_retirement");
  assert.equal(f.store.reconcileInterruptedSessionExecutionAtStartup().deliveries,1);
  assert.deepEqual(state(),["failed","failed","withdrawn"]);
  assert.equal(f.store.getSessionRuntimeBlocker(op.sessionId),null);
  assert.equal(f.store.reconcileInterruptedSessionExecutionAtStartup().deliveries,0);
});

test("self delivery cannot target a root, sibling, or ancestor", async t => {
  const f = await fixture(t);
  const child = f.child("Worker");
  const sibling = f.child("Sibling");
  const worker = f.open("worker", child.id);
  for (const [source, workerSessionId] of [[f.source, f.parent.id], [worker, sibling.id], [worker, f.parent.id]]) {
    await assert.rejects(f.coordinator.deliverChild(source, {workerSessionId, requestKey:"outside"}),
      {code:"TASK_PARENT_OUTSIDE_SCOPE"});
  }
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM child_session_delivery_operations").n, 0);
});

test("standalone delivery replays the operation without authorizing child cleanup", async t => {
  const f = await fixture(t);
  const child = f.child("Keep_working");
  const input = { workerSessionId: child.id, requestKey: "first" };
  const delivery = await f.coordinator.deliverChild(f.source, input);
  assert.equal(delivery.purpose, "deliver_only");
  assert.equal((await f.coordinator.deliverChild(f.source,input)).operationId,delivery.operationId);
  const port = projectWorkspaceTestStore(f.store);
  const claimed = await port.command("childDeliveryClaimOperation",[await port.query("childDeliveryGetOperation",[delivery.operationId])]);
  assert.equal(claimed.progress.purpose, "deliver_only");
  assert.equal(await port.query("childDeliveryAuthorizesCleanup",[child.id,delivery.operationId]),false);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM child_reclamation_receipts").n,0);
});

test("ordinary coordination context exposes useful children without an extra planning phase or an empty index", () => {
  const task = { id: "session:parent", coordination_enabled: 0 };
  const empty = buildTaskCoordinationContext(task, { children: [], dispatches: [] });
  assert.match(empty, /Coordination mode is OFF. Handle new work in this Session/);
  assert.match(empty, /unless the user explicitly requests delegation/);
  assert.match(empty, /Existing delegated work continues through the summary shadow/);
  assert.doesNotMatch(empty, /without .*explicit user request/);
  assert.doesNotMatch(empty, /Current bounded child\/dispatch index/);
  assert.match(buildTaskCoordinationContext({parent_logical_session_id:task.id}, {}), /corptie_child_deliver[^.]*request_key/);
  const populated = buildTaskCoordinationContext(task, { children: [{ id: "session:existing", title: "已有工作" }], dispatches: [] });
  assert.match(populated, /session:existing/);
  assert.match(populated, /Reuse suitable children and pending dispatches/);
  const pending = buildTaskCoordinationContext(task, { children: [], dispatches: [{ dispatchId: "dispatch:pending", status: "preparing" }] });
  assert.match(pending, /dispatch:pending/);
  assert.match(pending, /Reuse suitable children and pending dispatches/);
});

test("mode defaults off, root user update persists without revising the definition; child cannot enable", async t => {
  const f = await fixture(t);
  assert.equal(f.store.getWorkerSession(f.parent.id).coordination_enabled, 0);
  assert.ok(f.store.selectOne(`SELECT 1 FROM pragma_index_list('session_coordination_dispatches') idx
    JOIN pragma_index_info(idx.name) col WHERE col.name='operation_id' AND col.seqno=0`));
  const revision = f.store.getWorkerSession(f.parent.id).revision;
  (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: true }));
  assert.equal(f.store.getWorkerSession(f.parent.id).coordination_enabled, 1);
  assert.equal(f.store.getWorkerSession(f.parent.id).revision, revision);
  const child = f.child("Child");
  f.open("child", child.id);
  (await f.projectService.updateWorkerSession(child.id,{coordinationEnabled:true}));
  assert.equal(f.store.getWorkerSession(child.id).coordination_enabled,1);
  assert.match(buildTaskCoordinationContext(f.store.getWorkerSession(f.parent.id), null), /END this turn/);
});

test("creation accepts execution projection updates between async preflight and persistence", async t => {
  for (const provider of ["codex-app-server", "claude-sdk", "openclacky"]) await t.test(provider, async t => {
    const f = await fixture(t, provider);
    const original = f.collaboration.revalidate.bind(f.collaboration);
    let injected = false;
    f.collaboration.revalidate = async (...args) => {
      const result = await original(...args);
      if (!injected) {
        injected = true;
        f.store.updateWorkerSession(f.parent.id, { executionStatus: "running" });
      }
      return result;
    };
    const receipt = (await f.coordinator.acceptDispatch(f.source, { items: [f.item("race")] }));
    const id = receipt.dispatches[0].dispatchId;
    await f.coordinator.runDispatch(id);
    assert.equal((await f.coordinator.get(id)).status, "queued");
    assert.equal(f.starts.length, 1);
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM logical_sessions WHERE session_kind='worker' AND parent_logical_session_id=?", [f.parent.id]).n, 1);
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_mailbox_messages").n, 1);
  });
});

test("creation does not fence parent description changes", async t => {
  const f = await fixture(t);
  const original = f.collaboration.revalidate.bind(f.collaboration);
  let injected = false;
  f.collaboration.revalidate = async (...args) => {
    const result = await original(...args);
    if (!injected) {
      injected = true;
      await f.projectService.updateWorkerSession(f.parent.id, { });
    }
    return result;
  };
  const receipt = (await f.coordinator.acceptDispatch(f.source, { items: [f.item("changed")] }));
  await f.coordinator.runDispatch(receipt.dispatches[0].dispatchId);
  assert.equal((await f.coordinator.get(receipt.dispatches[0].dispatchId)).status, "queued");
  assert.equal(f.starts.length, 1);
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM logical_sessions WHERE session_kind='worker' AND parent_logical_session_id=?", [f.parent.id]).n, 1);
});

test("dispatch never polls or loops on an unexpected downstream conflict", async t => {
  for (const mode of ["continuous-status", "unchanged", "hierarchy", "other-error"]) await t.test(mode, async t => {
    const f = await fixture(t);
    let attempts = 0;
    f.collaboration.createWorkerSessionAndSession = async () => {
      attempts++;
      if (mode !== "unchanged") f.store.updateWorkerSession(f.parent.id, { executionStatus: attempts % 2 ? "running" : "completed" });
      if (mode === "hierarchy") f.store.bumpHierarchyRevision(f.parent.id);
      throw Object.assign(new Error("preflight rejected"), {
        code: mode === "other-error" ? "TASK_DELIVERY_BINDING_CHANGED" : "TASK_PARENT_VERSION_CONFLICT"
      });
    };
    const receipt = (await f.coordinator.acceptDispatch(f.source, { items: [f.item(mode)] }));
    await f.coordinator.runDispatch(receipt.dispatches[0].dispatchId);
    assert.equal(attempts, 1);
    assert.equal((await f.coordinator.get(receipt.dispatches[0].dispatchId)).status, "failed");
    assert.equal(f.starts.length, 0);
  });
});

test("parent CAS after Task persistence never restarts or delivers an instruction", async t => {
  const f = await fixture(t);
  const create = f.collaboration.createWorkerSessionAndSession.bind(f.collaboration);
  let attempts = 0;
  f.collaboration.createWorkerSessionAndSession = async (...args) => {
    attempts++;
    await create(...args);
    f.store.updateWorkerSession(f.parent.id, { executionStatus: "running" });
    throw Object.assign(new Error("late conflict"), { code: "TASK_PARENT_VERSION_CONFLICT" });
  };
  const receipt = (await f.coordinator.acceptDispatch(f.source, { items: [f.item("persisted")] }));
  await f.coordinator.runDispatch(receipt.dispatches[0].dispatchId);
  assert.equal(attempts, 1);
  assert.equal(f.starts.length, 1);
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM logical_sessions WHERE session_kind='worker' AND parent_logical_session_id=?", [f.parent.id]).n, 1);
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_mailbox_messages").n, 0);
  assert.equal((await f.coordinator.get(receipt.dispatches[0].dispatchId)).status, "failed");
});

test("admission returns before startup, freezes defaults, and mailbox owns one instruction on every Provider", async t => {
  for (const providerId of ["codex-app-server", "claude-sdk", "openclacky"]) await t.test(providerId, async t => {
    const f = await fixture(t, providerId);
    let release, signalStart; const gate = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { signalStart = resolve; }); f.hold(gate, signalStart);
    await f.store.updateSettings({ newSessionDefaults: { taskCreation: { providerId, model: "ordinary-model",
      scenes: { childTask: { providerId, model: "frozen-model", reasoningLevel: "high" } } } } });
    const input = { items: [f.item()] };
    const receipt = (await f.coordinator.acceptDispatch(f.source, input));
    assert.equal(receipt.dispatches[0].status, "accepted");
    assert.equal(f.starts.length, 0);
    const id = receipt.dispatches[0].dispatchId;
    const runtime = (await f.coordinator.get(id)).runtime_json;
    await f.store.updateSettings({ newSessionDefaults: { taskCreation: { providerId, model: "later-model", reasoningLevel: "low" } } });
    const repeated = (await f.coordinator.acceptDispatch(f.source, input));
    assert.equal(repeated.dispatches[0].dispatchId, id);
    const execution = f.coordinator.runDispatch(id);
    await started;
    assert.equal((await f.coordinator.get(id)).status, "preparing");
    release(); await execution;
    const row = (await f.coordinator.get(id));
    assert.equal(row.status, "queued");
    assert.equal(f.starts.length, 1);
    assert.equal(f.starts[0].model, "frozen-model");
    assert.equal(f.starts[0].reasoningLevel, "high");
    assert.equal(row.runtime_json, runtime);
    assert.equal(JSON.parse(row.request_json).text, null);
    const target = f.store.getWorkerSession(row.target_worker_session_id), logical = f.store.getLogicalSessionByLegacySessionId(target.legacy_session_id);
    const message = (await f.mailbox.get(logical.logicalSessionId, row.mailbox_message_id));
    assert.equal(message.body, input.items[0].text);
    const delivery = f.store.getMessageDelivery(row.mailbox_message_id);
    assert.equal(delivery.sessionId, target.legacy_session_id);
    assert.equal(delivery.messageId, row.operation_id);
    assert.equal(delivery.status, "queued");
    f.store.db.run("UPDATE sessions SET status='idle' WHERE id=?", [target.legacy_session_id]);
    const claim = await projectWorkspaceTestStore(f.store).beginMessageDispatch({
      sessionId:target.legacy_session_id,deliveryId:delivery.deliveryId,
      reference:logical.activeBinding,startedAt:new Date().toISOString()
    });
    assert.equal(claim.allowed,true,JSON.stringify(claim));
    assert.equal(message.senderSessionId, "session:parent");
    assert.equal(f.store.getAgentTask(row.operation_id).source.coordinationPurpose, "child_instruction");
    (await f.coordinator.acceptDispatch(f.source, input));
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_mailbox_messages").n, 1);
    (await assert.rejects(async () => (await f.coordinator.acceptDispatch(f.source, { items: [{ ...f.item(), text: "changed" }] })), { code: "IDEMPOTENCY_CONFLICT" }));
  });
});

test("dispatch replaces an irreversibly reclaimed target once and keeps an unrelated live amendment", async t => {
  const f=await fixture(t);
  const gone=f.child("retired"), live=f.child("current");
  f.open("live",live.id);
  f.store.db.run("UPDATE logical_sessions SET deletion_status='deleting' WHERE session_kind='worker' AND logical_session_id=?",[gone.id]);
  f.store.db.run("UPDATE logical_sessions SET deletion_status='deleted' WHERE session_kind='worker' AND logical_session_id=?",[gone.id]);
  const items=[gone,live].map(child=>({action:"send",workerSessionId:child.id,text:"继续",idempotencyKey:child.id}));
  const receipt=await f.coordinator.acceptDispatch(f.source,{items});
  assert.equal(receipt.accepted,true);
  assert.equal(receipt.dispatches[0].reassignedFromWorkerSessionId,gone.id);
  assert.equal(receipt.dispatches[0].status,"accepted");
  assert.equal(receipt.dispatches[0].mailboxMessageId,null);
  assert.ok(receipt.dispatches[1].mailboxMessageId);
  const replay=await f.coordinator.acceptDispatch(f.source,{items});
  assert.deepEqual(replay.dispatches.map(x=>x.dispatchId),receipt.dispatches.map(x=>x.dispatchId));
  const id=receipt.dispatches[0].dispatchId;
  await Promise.all([f.coordinator.runDispatch(id),f.coordinator.runDispatch(id)]);
  const replaced=await f.coordinator.get(id);
  assert.equal(replaced.status,"queued",replaced.error_message);
  assert.ok(replaced.target_worker_session_id && ![gone.id,live.id].includes(replaced.target_worker_session_id));
  assert.equal(f.starts.length,1);
  assert.equal((await f.coordinator.acceptDispatch(f.source,{items:[items[0]]})).dispatches[0].mailboxMessageId,replaced.mailbox_message_id);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_mailbox_messages WHERE source_id=?",[id]).n,1);
  const mixed=await f.coordinator.acceptDispatch(f.source,{items:[{...items[0],workerSessionId:f.parent.id,idempotencyKey:"outside"},items[1]]});
  assert.equal(mixed.dispatches[0].errorCode,"DISPATCH_TARGET_UNAVAILABLE");
  assert.equal(mixed.dispatches[0].targetWorkerSessionId,null);
  assert.equal(mixed.dispatches[1].dispatchId,receipt.dispatches[1].dispatchId);
});

test("batch is bounded at ten; queued child reuse needs no user evidence and rejects siblings or grandchildren", async t => {
  const f = await fixture(t);
  (await assert.rejects(async () => (await f.coordinator.acceptDispatch(f.source, { items: Array.from({ length: 101 }, (_, i) => f.item(String(i))) })), { code: "INVALID_TASK_BATCH_SIZE" }));
  const receipt = (await f.coordinator.acceptDispatch(f.source, { items: [f.item()] }));
  await f.coordinator.runDispatch(receipt.dispatches[0].dispatchId);
  const childId = (await f.coordinator.get(receipt.dispatches[0].dispatchId)).target_worker_session_id;
  const sent = (await f.coordinator.acceptDispatch(f.source, { items: [{ action: "send", workerSessionId: childId, text: "Additional requirement", idempotencyKey: "followup" }] }));
  await f.coordinator.runDispatch(sent.dispatches[0].dispatchId);
  assert.equal(f.starts.length, 1);
  (await assert.rejects(async () => (await f.coordinator.acceptDispatch(f.source, { items: [{ action: "send", workerSessionId: f.parent.id, text: "bad", idempotencyKey: "bad" }] })), { code: "TASK_PARENT_OUTSIDE_SCOPE" }));
  const childSessionId = f.store.getWorkerSession(childId).legacy_session_id;
  const childSource = { sessionId: childSessionId, providerBindingId: f.store.getLogicalSessionByLegacySessionId(childSessionId).activeBinding.bindingId };
  await assert.rejects(f.coordinator.acceptDispatch(childSource,{items:[f.item("grandchild")]}),
    {code:"CHILD_TASK_MANAGEMENT_FORBIDDEN"});
  (await assert.rejects(async () => (await f.coordinator.acceptDispatch({ ...f.source, providerBindingId: "stale" }, { items: [f.item("stale")] })), { code: "STALE_SESSION_ROUTE" }));
});

test("completion reports reach the summary Session in one batch without occupying the parent or granting acceptance", async t => {
  const f = await fixture(t);
  const {shadow_session_id:reportRecipient} = await f.shadow.ensure("session:parent");
  const receipt = (await f.coordinator.acceptDispatch(f.source, { items: [f.item("first"), f.item("second")] }));
  await Promise.all((await Promise.all(receipt.dispatches.map(async row => (await f.coordinator.runDispatch(row.dispatchId))))));
  f.store.db.run("UPDATE sessions SET status='running' WHERE id=?", [f.source.sessionId]);
  for (const accepted of receipt.dispatches) {
    const row = (await f.coordinator.get(accepted.dispatchId));
    const project = f.store.updateAgentTask(row.operation_id, { status: "completed", targetTurnId: "finished" });
    f.store.upsertTimelineItemProjection(project.sessionId,{id:`result:${row.dispatch_id}`,turnId:"finished",type:"agentMessage",text:"交付结果",status:"completed",createdAt:new Date().toISOString()});
    (await f.coordinator.onRuntimeEvent("AgentWorkCompleted", { task: project }));
  }
  (await f.coordinator.flushReports());
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_mailbox_messages WHERE recipient_session_id='session:parent'").n, 0);
  (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: false }));
  f.store.db.run("UPDATE sessions SET status='idle' WHERE id=?", [f.source.sessionId]);
  (await f.coordinator.flushReports());
  const reports = f.store.selectAll("SELECT * FROM session_mailbox_messages WHERE recipient_session_id=?", [reportRecipient]);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].intent, "response_required");
  assert.match(reports[0].body, /不代表目标完成或已验收/);
  assert.match(reports[0].body, /first|dispatch/);
  (await f.coordinator.flushReports());
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_mailbox_messages WHERE recipient_session_id=?", [reportRecipient]).n, 1);
  for (const row of receipt.dispatches) assert.notEqual(f.store.getWorkerSession((await f.coordinator.get(row.dispatchId)).target_worker_session_id).lifecycle_state, "done");
});

test("shadow receives child results while main is running without occupying the main queue", async t => {
  const f = await fixture(t);
  (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: true }));
  const shadow = new ShadowSessionService({ store: projectWorkspaceTestStore(f.store),
    createSession: async () => f.store.getSession(f.open("report_shadow", f.parent.id, { deferWorkerSessionProjection: true }).sessionId) });
  f.coordinator.shadow = shadow;
  const delegate = await shadow.ensure("session:parent");
  const receipt = (await f.coordinator.acceptDispatch(f.source, { items: [f.item("shadow_result")] }));
  const id = receipt.dispatches[0].dispatchId;
  await f.coordinator.runDispatch(id);
  const row = (await f.coordinator.get(id));
  const operation = f.store.updateAgentTask(row.operation_id, { status: "completed", targetTurnId: "result-turn" });
  f.store.upsertTimelineItemProjection(operation.sessionId, { id: "shadow-child-final", turnId: "result-turn",
    type: "agentMessage", text: "技术结果", status: "completed", createdAt: new Date().toISOString() });
  f.store.db.run("UPDATE sessions SET status='running' WHERE id=?", [f.source.sessionId]);
  (await f.coordinator.onRuntimeEvent("AgentWorkCompleted", { task: operation }));
  (await f.coordinator.flushReports());
  const messages = f.store.selectAll("SELECT * FROM session_mailbox_messages WHERE recipient_session_id=?", [delegate.shadow_session_id]);
  assert.equal(messages.length, 1);
  assert.equal(JSON.parse(messages[0].authorization_json).purpose, "shadow_report");
  (await f.coordinator.validateMailbox(messages[0], JSON.parse(messages[0].authorization_json)));
  assert.equal(f.store.listAgentTasksForSession(f.source.sessionId).length, 0);
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_mailbox_messages WHERE recipient_session_id='session:parent'").n, 0);
});

test("user messages outrank parent reports even at the claim boundary", async t => {
  const f = await fixture(t);
  const report = (await f.mailbox.receiveEvent({ recipientSessionId: "session:parent", sourceType: "background", sourceId: "report-source",
    body: "Report", intent: "response_required", priority: 100, idempotencyKey: "report-key",
    authorization: { ownerLogicalSessionId: "session:parent", sourceId: "report-source", purpose: "parent_report" } }));
  const reportID = (await f.mailbox.raw("session:parent", report.messageId)).operation_id;
  f.store.enqueueAgentTask({ operationId: "user:next", agentId: f.role.agentId, sessionId: f.source.sessionId, kind: "user", priority: 1, text: "Next user instruction", source: { type: "desktop" } });
  assert.equal(f.store.claimAgentTask(reportID), null);
  assert.equal(f.store.listQueuedAgentTasksForSession(f.source.sessionId)[0].operationId, "user:next");
  assert.ok(f.store.claimAgentTask("user:next"));
});

test("preparation failure retries with the same identity; unknown accepted delivery is never resent", async t => {
  const f = await fixture(t); f.fail("PREPARATION_FAILED");
  const result = (await f.coordinator.acceptDispatch(f.source, { items: [f.item()] }));
  const id = result.dispatches[0].dispatchId;
  await f.coordinator.runDispatch(id);
  assert.equal((await f.coordinator.get(id)).status, "failed");
  const workerSessionId = f.starts[0].workerSessionId;
  const summary = () => f.store.hierarchySummaries([f.parent.id]).get(f.parent.id);
  assert.equal(f.store.getWorkerSession(workerSessionId).creation_state, "failed");
  assert.equal(f.store.getWorkerSession(workerSessionId).creation_error_code, "PREPARATION_FAILED");
  assert.equal(summary().pendingChildren, undefined);
  assert.equal(summary().childCount, 0);
  const progress = await f.coordinator.progress.refresh(result.batchId);
  assert.equal(progress.items[0].state, "blocked");
  assert.match(progress.items[0].reason, /prepare failed/);
  f.fail(null);
  await f.coordinator.retryDispatch(f.source, id);
  assert.equal(f.store.getWorkerSession(workerSessionId).creation_state, "pending");
  assert.equal(f.store.getWorkerSession(workerSessionId).creation_error_code, null);
  assert.deepEqual(summary().pendingChildren.map(child => child.id), [workerSessionId]);
  await f.coordinator.runDispatch(id);
  const row = (await f.coordinator.get(id));
  assert.equal(row.status, "queued");
  assert.equal(row.target_worker_session_id, workerSessionId);
  assert.equal(f.starts[1].idempotencyKey, f.starts[0].idempotencyKey);
  assert.equal(summary().pendingChildren, undefined);
  assert.equal(summary().childCount, 1);
  f.store.updateAgentTask(row.operation_id, { status: "running", targetTurnId: null,
    source: { ...f.store.getAgentTask(row.operation_id).source, mailboxDispatchAttempted: true } });
  (await f.coordinator.recover());
  assert.equal((await f.coordinator.get(id)).status, "blocked");
  const retry=(await f.coordinator.retryDispatch(f.source,id));
  assert.equal(retry.status,"blocked");assert.equal(retry.errorCode,"DISPATCH_RECEIPT_NOT_FOUND");
  assert.equal(f.starts.length, 2);
});

test("recursive reclamation skips an empty failed descendant without waiting on a phantom receipt",async t=>{
  const f=await fixture(t), port=projectWorkspaceTestStore(f.store);
  // Current child sessions cannot dispatch grandchildren. Seed the older
  // persisted hierarchy without bypassing the live management policy.
  const worker=f.child("Worker");
  const empty=f.child("Empty").id;
  f.store.db.run("UPDATE logical_sessions SET parent_logical_session_id=? WHERE logical_session_id=?",[worker.id,empty]);
  f.store.db.run(`INSERT INTO session_coordination_dispatches(dispatch_id,source_session_id,parent_worker_session_id,source_role_id,
    idempotency_key,request_json,runtime_json,mode_at_admission,status,error_code,created_at,updated_at)
    VALUES ('dispatch:nested','logical:nested',?,?,'nested','{"action":"create"}','{}',1,'failed','ERR_SQLITE_ERROR','01','01')`,
    [worker.id,f.role.agentId]);
  f.store.db.run(`UPDATE logical_sessions SET created_by_session_id='logical:nested',idempotency_key='coordination:dispatch:nested',
    creation_intent_fingerprint='nested' WHERE session_kind='worker' AND logical_session_id=?`,[empty]);
  f.store.setWorkerSessionCreationState(empty,"failed","ERR_SQLITE_ERROR");
  assert.equal(f.store.getWorkerSession(empty).creation_state,"failed");
  const {operationId}=await port.command("requestNativeChildReclamation",[worker.id,{type:"user",id:"user:local-macos"}]);
  const op=await port.query("childDeliveryGetOperation",[operationId]);
  assert.equal((await port.command("childDeliveryClaimOperation",[op])).state,"running");
  assert.equal(f.store.selectOne("SELECT 1 FROM child_reclamation_receipts WHERE worker_session_id=?",[empty]),null);
  assert.equal(f.store.selectOne("SELECT 1 FROM coordination_waits WHERE subject=?",[empty]),null);
});

test("single, mixed, native and repeated reclamation skip the exact empty failure without capturing its retry",async t=>{
  const f=await fixture(t), port=projectWorkspaceTestStore(f.store);
  f.fail("ERR_SQLITE_ERROR");
  const {dispatches:[create]}=await f.coordinator.acceptDispatch(f.source,{items:[f.item("empty")]});
  await f.coordinator.runDispatch(create.dispatchId);
  const workerSessionId=f.starts[0].workerSessionId;
  const item={action:"request_reclamation",workerSessionId,text:"close",idempotencyKey:"skip"};
  const [first]=(await f.coordinator.acceptDispatch(f.source,{items:[item]})).dispatches;
  assert.equal(first.reclamation.state,"skipped");
  assert.equal((await port.command("requestNativeChildReclamation",[workerSessionId,{type:"user",id:"user:local-macos"}])).skipped,true);
  const other=f.child("Other");
  const mixed=await f.coordinator.acceptDispatch(f.source,{items:[{...item,idempotencyKey:"skip2"},{...item,workerSessionId:other.id,idempotencyKey:"real"}]});
  assert.equal(mixed.dispatches[0].reclamation.state,"skipped");
  assert.ok(mixed.dispatches[1].reclamation.operationId);
  assert.deepEqual(f.store.hierarchySummaries([f.parent.id]).get(f.parent.id).reclamationBatch,{completed:0,total:1});
  f.fail(null);
  await f.coordinator.retryDispatch(f.source,create.dispatchId);
  await f.coordinator.runDispatch(create.dispatchId);
  assert.equal(f.store.getWorkerSession(workerSessionId).creation_state,"ready");
  assert.equal((await f.coordinator.acceptDispatch(f.source,{items:[item]})).dispatches[0].dispatchId,first.dispatchId);
  await f.coordinator.recover();
  assert.equal(f.store.selectOne("SELECT 1 FROM child_session_delivery_operations WHERE child_worker_session_id=?",[workerSessionId]),null);
  assert.equal(f.store.selectOne("SELECT 1 FROM child_reclamation_receipts WHERE worker_session_id=?",[workerSessionId]),null);
});

test("recovery withdraws only an untouched empty reclamation and allows the original create to retry",async t=>{
  const f=await fixture(t);
  f.fail("ERR_SQLITE_ERROR");
  const {dispatches:[create]}=await f.coordinator.acceptDispatch(f.source,{items:[f.item("legacy")]});
  await f.coordinator.runDispatch(create.dispatchId);
  const workerSessionId=f.starts[0].workerSessionId;
  f.store.setWorkerSessionCreationState(workerSessionId,"pending");
  const item={action:"request_reclamation",workerSessionId,text:"close",idempotencyKey:"old"};
  const [wrong]=(await f.coordinator.acceptDispatch(f.source,{items:[item]})).dispatches;
  const id=wrong.reclamation.operationId;
  f.store.setWorkerSessionCreationState(workerSessionId,"failed","ERR_SQLITE_ERROR");
  f.store.db.run(`UPDATE child_session_delivery_operations SET state='blocked',error_code='STARTUP_ALLOCATION_REQUIRES_INSPECTION',
    progress_json=json_set(progress_json,'$.gitJobId','unknown') WHERE operation_id=?`,[id]);
  const read=()=>f.store.selectOne("SELECT * FROM child_session_delivery_operations WHERE operation_id=?",[id]);
  await f.coordinator.recover();
  assert.equal(read().state,"blocked");
  f.store.db.run("UPDATE child_session_delivery_operations SET progress_json=json_remove(progress_json,'$.gitJobId') WHERE operation_id=?",[id]);
  await f.coordinator.recover();
  assert.equal(read().state,"superseded");
  assert.equal(JSON.parse(read().progress_json).withdrawal.receipt.operation_id,id);
  assert.equal(f.store.selectOne("SELECT 1 FROM child_reclamation_receipts WHERE worker_session_id=?",[workerSessionId]),null);
  assert.equal((await f.coordinator.get(wrong.dispatchId)).status,"cancelled");
  await f.coordinator.recover();
  assert.equal((await f.coordinator.acceptDispatch(f.source,{items:[item]})).dispatches[0].reclamation.state,"skipped");
  f.fail(null);
  const port=projectWorkspaceTestStore(f.store);
  const [entry]=(await port.query("previewChildReclamationHistory",[f.parent.id,""])).items;
  assert.equal(entry.disposition,"not_started");
  assert.equal(entry.createId,create.dispatchId);
  const retry=()=>port.command("resolvePendingChildRequest",[f.parent.id,{action:"retry_creation",
    dispatchId:entry.createId,updatedAt:entry.createUpdatedAt},{type:"user",id:"user:local-macos"}]);
  await assert.rejects(port.command("resolvePendingChildRequest",[f.parent.id,{action:"retry_creation",
    dispatchId:entry.createId,updatedAt:entry.createUpdatedAt},{type:"agent",id:"user:local-macos"}]),{code:"TASK_DELETE_FORBIDDEN"});
  assert.equal((await retry()).status,"accepted");
  await assert.rejects(retry(),{code:"CHILD_REQUEST_CHANGED"});
  assert.equal(f.store.getWorkerSession(workerSessionId).creation_state,"pending");
  await f.coordinator.runDispatch(create.dispatchId);
  assert.equal(f.store.getWorkerSession(workerSessionId).creation_state,"ready");
});

test("recovery retires two failed child creations without starting or deleting either Task", async t => {
  const f = await fixture(t);
  const port = projectWorkspaceTestStore(f.store);
  const { dispatches } = await f.coordinator.acceptDispatch(f.source, { items: [f.item("first"), f.item("second")] });
  f.fail("ERR_SQLITE_ERROR");
  const summary = () => f.store.hierarchySummaries([f.parent.id]).get(f.parent.id);
  for (const { dispatchId } of dispatches) {
    await f.coordinator.runDispatch(dispatchId);
    // Old versions committed the failure receipt and left this staging row pending.
    f.store.setWorkerSessionCreationState(f.starts.at(-1).workerSessionId, "pending");
  }
  const before = summary();
  assert.equal(before.childCount, 2);
  assert.deepEqual(before.pendingChildren.map(row => row.activity.state), ["preparing", "preparing"]);
  assert.equal((await port.readDeletionChildWorkerSessions(f.parent.id)).length, 2);
  const revision = f.store.stateRevision();
  await f.coordinator.recover();
  const settled = summary();
  assert.equal(settled.childCount, 0);
  assert.equal(settled.activeChildCount, 0);
  assert.equal(settled.pendingChildren, undefined);
  assert.ok(settled.revision > before.revision);
  assert.ok(f.store.selectOne("SELECT 1 FROM state_change_log WHERE revision>? AND entity_type='workerSession' AND entity_id=?",
    [revision, f.parent.id]));
  assert.equal(f.store.hasWorkerSessionChildren(f.parent.id), false);
  assert.deepEqual(await port.readDeletionChildWorkerSessions(f.parent.id), []);
  assert.deepEqual((await f.coordinator.reclaimAll(f.source, { requestKey: "empty-reclaim" })).targets, []);
  await f.coordinator.recover();
  assert.equal(summary().revision, settled.revision);
  assert.equal(f.starts.length, 2);
  for (const { workerSessionId } of f.starts) {
    const task = f.store.getWorkerSession(workerSessionId);
    assert.equal(task.creation_state, "failed");
    assert.equal(task.creation_error_code, "ERR_SQLITE_ERROR");
    assert.equal(task.deletion_status, null);
    assert.equal(task.legacy_session_id, null);
    assert.ok(task.creation_intent_json);
  }
  for (const { dispatchId } of dispatches) {
    const receipt = await f.coordinator.get(dispatchId);
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.target_worker_session_id, null);
    assert.equal(receipt.mailbox_message_id, null);
  }
  f.store.db.run("UPDATE sessions SET status='idle' WHERE id=?", [f.source.sessionId]);
  f.store.updateWorkerSession(f.parent.id, { executionStatus: "idle" });
  assert.equal(f.store.setWorkerSessionArchived(f.parent.id, true).archived, 1);
});

test("unstarted creation recovery requires an exact failure and no startup or historical resource", async t => {
  const f = await fixture(t);
  const names = ["timeout", "unconfirmed", "source", "key", "mailbox", "workspace", "startup", "history", "other"];
  const { dispatches } = await f.coordinator.acceptDispatch(f.source, { items: names.map(name => f.item(name)) });
  const ids = {};
  for (const [index, name] of names.entries()) {
    const { dispatchId } = dispatches[index];
    f.fail(name === "timeout" ? "ETIMEDOUT" : "PREPARATION_FAILED");
    await f.coordinator.runDispatch(dispatchId);
    const id = ids[name] = f.starts.at(-1).workerSessionId;
    if (name === "timeout") assert.equal(f.store.getWorkerSession(id).creation_state, "pending");
    else f.store.setWorkerSessionCreationState(id, "pending");
    if (name === "unconfirmed") f.store.db.run("UPDATE session_coordination_dispatches SET status='unknown' WHERE dispatch_id=?", [dispatchId]);
    if (name === "source") f.store.db.run("UPDATE logical_sessions SET created_by_session_id='logical:other' WHERE session_kind='worker' AND logical_session_id=?", [id]);
    if (name === "key") f.store.db.run("UPDATE logical_sessions SET idempotency_key='unrelated' WHERE session_kind='worker' AND logical_session_id=?", [id]);
    if (name === "mailbox") f.store.db.run("UPDATE session_coordination_dispatches SET mailbox_message_id='sent' WHERE dispatch_id=?", [dispatchId]);
    if (name === "history") f.open("history", id);
    if (name === "workspace") f.store.db.run(`INSERT INTO workspace_creation_requests
      (operation_id,idempotency_key,input_fingerprint,source_session_id,logical_session_id,project_id,worker_session_id,
       repository_id,target_path,status,created_at,updated_at)
      VALUES ('op','key','hash','session:parent','session:parent',?,?,'repository:test','/tmp','pending','01','01')`, [f.project.id,id]);
    if (name === "startup") {
      f.store.db.run(`INSERT INTO workspaces(workspace_id,kind,ownership,created_at,updated_at)
        VALUES ('ws','linkedLocal','userManaged','01','01')`);
      f.store.db.run(`INSERT INTO git_repositories(repository_id,workspace_id,common_git_dir,discovered_at,last_validated_at)
        VALUES ('repository:test','ws','/tmp/test.git','01','01')`);
      f.store.db.run(`INSERT INTO project_session_startup_operations
        (startup_operation_id,project_id,worker_session_id,assignee_agent_id,provider_id,repository_id,source_session_id,
         idempotency_key,request_fingerprint,state,correlation_id,allocated_at,updated_at)
        VALUES ('startup:test',?,?,?,'codex-app-server','repository:test','session:parent',?,'hash','allocated','cid','01','01')`,
      [f.project.id, id, f.role.agentId, f.starts.at(-1).idempotencyKey]);
    }
  }
  await projectWorkspaceTestStore(f.store).command("taskCoordinationRecover", [{ stage: "creations" }]);
  for (const name of names) {
    assert.equal(f.store.getWorkerSession(ids[name]).creation_state, name === "other" ? "failed" : "pending", name);
  }
  const summary = f.store.hierarchySummaries([f.parent.id]).get(f.parent.id);
  assert.equal(summary.childCount, names.length - 1);
  assert.equal(summary.pendingChildren.length, names.length - 1);
  assert.throws(() => f.store.setWorkerSessionArchived(f.parent.id, true), { code: "TASK_HAS_CHILDREN" });
});

test("restart resumes accepted preparation even after mode is switched off", async t => {
  const f = await fixture(t);
  f.coordinator.runDispatch = async () => {};
  const accepted = (await f.coordinator.acceptDispatch(f.source, { items: [f.item("recover")] }));
  (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: false }));
  const restored = new TaskCoordinationService({ store: projectWorkspaceTestStore(f.store), collaboration: f.collaboration, mailbox: f.mailbox });
  f.collaboration.taskCoordinationService = restored;
  (await restored.recover());
  await restored.runDispatch(accepted.dispatches[0].dispatchId);
  assert.equal((await restored.get(accepted.dispatches[0].dispatchId)).status, "queued");
  assert.equal(f.starts.length, 1);
  assert.equal(f.store.listWorkerSessionCoordinationDispatches(f.parent.id).length, 1);
});

test("retry reports failure without prose and later delivers the actual final result", async t => {
  const f = await fixture(t);
  const {shadow_session_id:reportRecipient} = await f.shadow.ensure("session:parent"); f.fail("PREPARATION_FAILED");
  f.store.db.run("UPDATE sessions SET status='idle' WHERE id=?", [f.source.sessionId]);
  const receipt = (await f.coordinator.acceptDispatch(f.source, { items: [f.item("report_retry")] }));
  const id = receipt.dispatches[0].dispatchId;
  await f.coordinator.runDispatch(id); (await f.coordinator.flushReports());
  const failedReportID = (await f.coordinator.get(id)).report_message_id;
  assert.ok(failedReportID);
  f.fail(null); (await f.coordinator.retryDispatch(f.source, id)); await f.coordinator.runDispatch(id);
  const project = f.store.updateAgentTask((await f.coordinator.get(id)).operation_id, { status: "completed", targetTurnId: "retry-turn" });
  f.store.upsertTimelineItemProjection(project.sessionId,{id:"result:retry",turnId:"retry-turn",type:"agentMessage",text:"实际交付",status:"completed",createdAt:new Date().toISOString()});
  (await f.coordinator.onRuntimeEvent("AgentWorkCompleted", { task: project })); (await f.coordinator.flushReports());
  const successReportID = (await f.coordinator.get(id)).report_message_id;
  assert.ok(successReportID);
  assert.notEqual(successReportID, failedReportID);
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_mailbox_messages WHERE recipient_session_id=?", [reportRecipient]).n,2);
  const current = (await f.mailbox.raw(reportRecipient, successReportID));
  (await f.coordinator.validateMailbox(current, JSON.parse(current.authorization_json)));
});

test("adopted child instructions recover from the mailbox turn, not the cancelled queue placeholder", async t => {
  const f = await fixture(t);
  const {shadow_session_id:reportRecipient} = await f.shadow.ensure("session:parent");
  const accepted = (await f.coordinator.acceptDispatch(f.source, { items: [f.item("adopt")] }));
  const id = accepted.dispatches[0].dispatchId;
  await f.coordinator.runDispatch(id);
  const row = (await f.coordinator.get(id)), child = f.store.getWorkerSession(row.target_worker_session_id);
  const logical = f.store.getLogicalSessionByLegacySessionId(child.legacy_session_id);
  const turn = { sessionId: child.legacy_session_id, bindingId: logical.activeBinding.bindingId,
    routingVersion: logical.routingVersion, turnId: "adopted-turn", executionStatus: "running" };
  f.store.upsertSessionTurn(turn);
  (await f.mailbox.adopt(logical.logicalSessionId, [row.mailbox_message_id]));
  assert.equal(f.store.getAgentTask(row.operation_id).status, "cancelled");
  f.store.upsertSessionTurn({ ...turn, executionStatus: "blocked" });
  (await f.coordinator.recover()); assert.equal((await f.coordinator.get(id)).status, "waiting_input");
  const progress = () => f.coordinator.progress.refresh(accepted.batchId);
  f.store.upsertTimelineItemProjection(turn.sessionId, { id:"child:question", turnId:turn.turnId, bindingId:turn.bindingId,
    type:"userInput",status:"pending",text:"Choose an option",createdAt:new Date().toISOString() });
  assert.equal((await progress()).items[0].state,"waiting_input");
  const notice = f.store.selectOne("SELECT notice_id FROM child_progress_attention WHERE owner_id=?", [id]);
  assert.ok(notice?.notice_id);
  f.store.db.run("UPDATE session_items SET status='submitted' WHERE session_id=? AND id='child:question'", [turn.sessionId]);
  f.store.upsertSessionTurn({ ...turn, executionStatus: "running" });
  (await f.coordinator.recover());
  assert.equal((await progress()).items[0].state,"running");
  assert.equal(f.store.selectOne("SELECT notice_id FROM child_progress_attention WHERE owner_id=?", [id])?.notice_id,undefined);


  const diagnostic = await new CoordinationReadService({store:projectWorkspaceTestStore(f.store),mailbox:f.mailbox}).execute({...f.source,logicalSessionId:"session:parent",bindingId:f.source.providerBindingId},f.parent.id,{tool:"read_execution",workerSessionId:child.id});
  assert.equal(diagnostic.status,"running");
  assert.equal(diagnostic.timestamps.endedAt,null);
  const retry = (await f.coordinator.retryDispatch(f.source,id));
  assert.equal(retry.status,"running");
  assert.equal(retry.retryAction,"reuse_running");
  assert.equal(retry.originalTurnId,"adopted-turn");
  (await f.coordinator.recover());
  assert.equal((await f.coordinator.get(id)).status, "running");
  f.store.db.run(`INSERT INTO session_items(id,session_id,turn_id,turn_status,type,title,text,binding_id,presentation_role,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`, ["final:adopted", child.legacy_session_id, turn.turnId, "completed", "agentMessage", "Result", "Exact child result", turn.bindingId, "final_answer", new Date().toISOString()]);
  f.store.upsertSessionTurn({ ...turn, executionStatus: "completed" });
  assert.equal((await f.coordinator.retryDispatch(f.source,id)).status,"completed");
  (await f.coordinator.recover());
  assert.equal((await f.coordinator.get(id)).status, "completed");
  f.store.db.run("UPDATE sessions SET status='idle' WHERE id=?", [f.source.sessionId]);
  (await f.coordinator.flushReports());
  const report = f.store.selectOne("SELECT body FROM session_mailbox_messages WHERE recipient_session_id=? AND body LIKE '%final:adopted%'", [reportRecipient]);
  assert.ok(report);
  assert.match(report.body, /Exact child result/);
  assert.match(report.body, /final:adopted/);
  assert.match(report.body, /adopted-turn/);
});

test("failed batches retain independent dispatch outcomes and only safe preparation retries", async t => {
  const f = await fixture(t);
  const receipts = (await f.coordinator.acceptDispatch(f.source, { items: [f.item("a"), f.item("b")] }));
  const original = f.collaboration.createWorkerSessionAndSession.bind(f.collaboration);
  f.collaboration.createWorkerSessionAndSession = (...args) => args[2].title === "Child_b"
    ? Promise.reject(Object.assign(new Error("child b unavailable"), { code: "PREPARATION_FAILED" })) : original(...args);
  await Promise.all((await Promise.all(receipts.dispatches.map(async row => (await f.coordinator.runDispatch(row.dispatchId))))));
  assert.equal((await f.coordinator.get(receipts.dispatches[0].dispatchId)).status, "queued");
  assert.equal((await f.coordinator.get(receipts.dispatches[1].dispatchId)).status, "failed");
  assert.equal(f.starts.length, 1);
});

test("Session capabilities and service expose no direct child deletion", async t => {
  const f = await fixture(t);
  const capabilities = (await f.collaboration.capabilities(f.source, f.role.agentId));
  assert.ok(capabilities.actions.includes("tasks.instruct_child"));
  assert.equal(capabilities.actions.some(action => action.includes("delete")), false);
  assert.deepEqual(capabilities.destructiveActions, []);
  assert.equal(typeof f.collaboration.deleteChildTask, "undefined");
  assert.doesNotMatch(buildTaskCoordinationContext(f.parent, null), /corptie_collaboration_tasks_delete_child/);
});

test("retired deletion HTTP endpoint stages a user decision without deleting", async t => {
  const f = await fixture(t);
  const child = f.child("Preserved_child");
  const composition = createWorkerSessionExecutionComposition({ store: projectWorkspaceTestStore(f.store), projectService: f.projectService,
    inspectWorkerSessionWorktree: async () => ({ status: "none", worktree: null }), removeWorkerSessionDeletionWorktree: async () => ({}),
    sessionApplicationService: { deleteSessionForWorkerSessionDeletion: async () => { assert.fail("must wait for user"); } }, artifactService: {}, emitEvent() {},
    ensureWorkerSessionWorkspace: async () => ({}) });
  f.coordinator.deletion = composition.taskDeletionService;
  const inspectDiscard = composition.taskDeletionService.inspect.bind(composition.taskDeletionService);
  composition.taskDeletionService.inspect = async (...args) => ({ ...await inspectDiscard(...args), risks: [{ code: "NOT_DELIVERED_TO_PARENT" }] });
  let status, payload;
  const request = Readable.from([Buffer.from(JSON.stringify({ childWorkerSessionId: child.id, idempotencyKey: "old-delete" }))]);
  request.method = "POST";
  request.headers = { "x-corptie-agent-id": f.role.agentId, "x-corptie-session-id": f.source.sessionId, "x-corptie-provider-binding-id": f.source.providerBindingId };
  await new Promise(resolve => {
    const response = { writeHead(code) { status = code; }, end(body) { payload = JSON.parse(body); resolve(); } };
    handleCollaborationHttpRequest({ request, response, url: new URL("http://local/internal/collaboration/worker-sessions/delete-child"),
      core: f.core, sessionCollaborationService: f.collaboration });
  });
  assert.equal(status, 202, JSON.stringify(payload));
  assert.equal(payload.requiresUserConfirmation, true);
  assert.equal(payload.accepted, false);
  assert.equal(f.store.getWorkerSession(child.id).deletion_status, null);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_deletion_operations").n, 0);
});

test("MCP schemas and HTTP dispatch share authenticated Session context", async t => {
  const f = await fixture(t);
  f.store.db.run("DELETE FROM agent_sessions WHERE session_id=?", [f.source.sessionId]);
  const tool = collaborationDynamicTools.find(row => row.name === "corptie_child_create");
  const args = { items: [{ text: "Do this", idempotency_key: "transport", title: "Transport", role_id: f.role.agentId }] };
  const validate = new Ajv({ strict: false }).compile(tool.inputSchema);
  assert.equal(validate(args), true, JSON.stringify(validate.errors));
  const calls = [];
  await callCollaborationDynamicTool({ post: async (path, body) => calls.push({ path, body }) }, tool.name, args);
  let status, payload;
  const request = Readable.from([Buffer.from(JSON.stringify(calls[0].body))]); request.method = "POST";
  request.headers = { "x-corptie-session-id": f.source.sessionId, "x-corptie-provider-binding-id": f.source.providerBindingId };
  await new Promise(resolve => {
    const response = { writeHead(code) { status = code; }, end(body) { payload = JSON.parse(body); resolve(); } };
    handleCollaborationHttpRequest({ request, response, url: new URL(`http://local${calls[0].path}`),
      core: f.core, sessionCollaborationService: f.collaboration });
  });
  assert.equal(status, 202, JSON.stringify(payload)); assert.equal(payload.accepted, true);
  const id = payload.dispatches[0].dispatchId;
  await f.coordinator.runDispatch(id);
  const accepted = await f.coordinator.get(id);
  assert.ok(accepted.target_worker_session_id, JSON.stringify(accepted));
  assert.equal(accepted.source_session_id, "session:parent");
  assert.equal(accepted.source_role_id, f.role.agentId);
});

test("native Detail toggle is session scoped, independent of task revision and available to child controls", async t => {
  const f = await fixture(t);
  const identity = { kind: "local_user", principalId: "owner" };
  const bound = () => ({ sessionId: "session:parent", logicalSessionId: "session:parent", task: f.store.getWorkerSession(f.parent.id) });
  const ports = createDetailBusinessActionPorts({ inspector: { scope: bound, updateWorkerSession: async (id, fields) => (await f.projectService.updateWorkerSession(id, fields)),
    perform: async (_scope, operation, fields) => { assert.equal(operation, "workerSession.update"); return (await f.projectService.updateWorkerSession(f.parent.id, fields)); } } });
  const registry = createDetailActionRegistry(ports), scope = { sessionId: "session:parent", identity };
  const document = projectNativeBusinessDocument({ logicalSessionId: "session:parent", session: f.store.getSession(f.source.sessionId),
    task: f.store.getWorkerSession(f.parent.id), project: f.project }, {}, "test-generation", { editors: true });
  const card = document.cards.find(card => card.kind === "taskInfo");
  assert.equal(card.data.coordinationEnabled, false);
  const action = card.actions.find(action => action.operation === "workerSession.coordination.update");
  assert.ok(action);
  const prepared = await registry.prepare({ action, fields: { coordinationEnabled: true }, expectedResourceRevision: action.expectedResourceRevision, scope });
  await prepared.port.execute(scope, action.target, { coordinationEnabled: true }, { resource: prepared.resource, fingerprint: "toggle-mode" });
  assert.equal(f.store.getWorkerSession(f.parent.id).coordination_enabled, 1);
  await registry.prepare({ action, fields: { coordinationEnabled: false }, expectedResourceRevision: "older-task-version", scope });
  const child = f.child("Child_view");
  f.open("child", child.id);
  const childDoc = projectNativeBusinessDocument({ logicalSessionId: child.id, session: { sessionKind: "worker" }, task: child, project: f.project }, {}, "test-generation", { editors: true });
  assert.equal(childDoc.cards.find(row => row.kind === "taskInfo").actions.some(row => row.operation === "workerSession.coordination.update"), true);
  const childPorts = createDetailBusinessActionPorts({ inspector: {
    scope: () => ({ sessionId: child.id, logicalSessionId: child.id, task: f.store.getWorkerSession(child.id) }),
    updateWorkerSession: async (id, fields) => (await f.projectService.updateWorkerSession(id, fields)),
    perform: async (_scope, operation, fields) => { assert.equal(operation, "workerSession.update"); return (await f.projectService.updateWorkerSession(child.id, fields)); }
  } });
  const childRegistry = createDetailActionRegistry(childPorts);
  const childScope = { sessionId: child.id, identity };
  for (const enabled of [true, false]) {
    const current = f.store.getWorkerSession(child.id);
    const currentDoc = projectNativeBusinessDocument({ logicalSessionId: child.id, session: { sessionKind: "worker" }, task: current }, {}, "test-generation", { editors: true });
    const action = currentDoc.cards.find(row => row.kind === "taskInfo").actions.find(row => row.operation === "workerSession.coordination.update");
    const prepared = await childRegistry.prepare({ action, fields: { coordinationEnabled: enabled }, expectedResourceRevision: action.expectedResourceRevision, scope: childScope });
    await prepared.port.execute(childScope, action.target, { coordinationEnabled: enabled }, { resource: prepared.resource, fingerprint: `child-${enabled}` });
    assert.equal(f.store.getWorkerSession(child.id).coordination_enabled, Number(enabled));
  }
});

test("desktop production composition saves enable and disable through real inspector commands and durable receipts", async t => {
  const f = await fixture(t);
  const identity = { kind: "local_user", principalId: "local-user" };
  const authenticate = () => identity;
  const snapshot = () => projectNativeBusinessDocument({ logicalSessionId: "session:parent",
    session: f.store.getSession(f.source.sessionId), task: f.store.getWorkerSession(f.parent.id), project: f.project }, {}, "desktop-integration", { editors: true });
  const options = { store: f.store, commandAPI: new ClientSessionAPI({ store: f.store }), projectService: f.projectService,
    documentService: { nativeWorkerSessionSettingsEnabled: true, nativeActionDocument: () => assert.fail("field write read the detail document") },
    resolveSession: () => ({ sessionId: f.source.sessionId, logicalSessionId: "session:parent" }) };
  assert.throws(() => createLocalDetailBusinessActionService({ ...options, projectService: {} }), /updateWorkerSession/);
  const actions = createLocalDetailBusinessActionService(options).forProfile({ catalog: "native-business-v1" });
  const request = (enabled, requestId) => {
    const document = snapshot(), card = document.cards.find(card => card.kind === "taskInfo");
    const action = card.actions.find(action => action.operation === "workerSession.coordination.update");
    return { schemaVersion: 1, documentId: document.documentId, cardId: card.id, actionId: action.id,
      requestId, fields: { coordinationEnabled: enabled } };
  };
  const enable = request(true, "desktop_enable_coordination");
  assert.equal(enable.actionId, "task-coordination-setting", "new user actions must not reconcile the broken legacy action identity");
  const enabled = await actions.command(identity, "session:parent", enable, authenticate);
  assert.equal(enabled.status, "completed", JSON.stringify(enabled));
  assert.equal(f.store.getWorkerSession(f.parent.id).coordination_enabled, 1);
  const disabled = await actions.command(identity, "session:parent", request(false, "desktop_disable_coordination"), authenticate);
  assert.equal(disabled.status, "completed", JSON.stringify(disabled));
  assert.equal(f.store.getWorkerSession(f.parent.id).coordination_enabled, 0);
  assert.equal((await actions.command(identity, "session:parent", enable, authenticate)).status, "completed");
  assert.equal(f.store.getWorkerSession(f.parent.id).coordination_enabled, 0, "receipt recovery must not replay an old enable mutation");
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM client_command_receipts WHERE status='unknown'").n, 0);
});

test("paired mobile HTTP toggle uses the injected shared Detail service, persists and recovers without replay", async t => {
  const f = await fixture(t);
  const authority = new ClientDeviceAuthority(join(f.store.dataRoot, "test-devices"));
  await authority.initialize();
  const invitation = authority.invite();
  const claim = authority.claim({ ...invitation, name: "Test iPhone" });
  await authority.approve(invitation.pairingId, true);
  const credentials = await authority.exchange(claim);
  const authenticate = () => authority.authenticate(credentials.accessToken);
  const snapshot = () => projectNativeBusinessDocument({ logicalSessionId: "session:parent",
    session: f.store.getSession(f.source.sessionId), task: f.store.getWorkerSession(f.parent.id), project: f.project }, {}, "mobile-integration", { editors: true });
  const resolveSession = () => ({ sessionId: f.source.sessionId, logicalSessionId: "session:parent" });
  const detailActionService = createLocalDetailBusinessActionService({ store: f.store, projectService: f.projectService,
    commandAPI: new ClientSessionAPI({ store: projectWorkspaceTestStore(f.store), messageStore:projectWorkspaceTestStore(f.store) }), databaseStore:projectWorkspaceTestStore(f.store), resolveSession,
    documentService: { nativeWorkerSessionSettingsEnabled: true, nativeActionDocument: () => assert.fail("field write read the detail document") } });
  const gateway = new ClientDeviceGateway(authority, { detailActionService, detailWritesAllowed: true,
    sessionAPI: { inspector: new ClientInspectorAPI({ store: f.store, databaseStore:projectWorkspaceTestStore(f.store), resolveSession,
      updateWorkerSession: () => { throw new Error("Mobile fallback inspector must not shadow the shared Detail service"); } }) } });
  const server = createServer((request, response) => gateway.handle(request, response));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}/client/v1/sessions/session:parent/detail`;
  const headers = { authorization: `Bearer ${credentials.accessToken}`,
    accept: "application/json; corptie-detail=native-business-v1", "content-type": "application/json" };
  const command = async (enabled, requestId) => {
    const document = snapshot(), card = document.cards.find(card => card.kind === "taskInfo");
    const action = card.actions.find(action => action.operation === "workerSession.coordination.update");
    const response = await fetch(`${base}/actions`, { method: "POST", headers, body: JSON.stringify({ schemaVersion: 1,
      requestId, documentId: document.documentId, cardId: card.id, actionId: action.id,
      expectedResourceRevision: action.expectedResourceRevision, fields: { coordinationEnabled: enabled } }) });
    const receipt = await response.json();
    assert.equal(response.status, 200, JSON.stringify(receipt));
    assert.equal(receipt.status, "completed", JSON.stringify(receipt));
  };
  await command(true, "mobile_enable_coordination");
  assert.equal(f.store.getWorkerSession(f.parent.id).coordination_enabled, 1);
  await command(false, "mobile_disable_coordination");
  assert.equal(f.store.getWorkerSession(f.parent.id).coordination_enabled, 0);
  const recovered = await fetch(`${base}/receipts/mobile_enable_coordination`, { headers });
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).status, "completed");
  assert.equal(f.store.getWorkerSession(f.parent.id).coordination_enabled, 0);
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM client_command_receipts WHERE device_id=? AND status='completed'", [credentials.deviceId]).n, 2);
});

test("coordination publishes processing before its planner returns on both supported Providers", async t => {
  for (const provider of ["codex-app-server", "claude-sdk"]) await t.test(provider, async t => {
    const f = await restrictedFixture(t, provider);
    const reference = f.reference();
    const binding = f.store.getAgentSessionBinding(reference.bindingId);
    const create = id => f.store.createUserMessageDelivery({ deliveryId: id, messageId: `message:${id}`,
      sessionId: reference.sessionId, binding, agentId: f.role.agentId, text: "请协调处理" });
    const admitted = create("delivery:coordination-feedback");
    create("delivery:still-queued");
    f.store.updateMessageDelivery(admitted.delivery.deliveryId, { status: "dispatching", attemptCount: 1 });
    f.store.updateAgentTask(admitted.task.operationId, { status: "running" });
    const revision = f.store.sessionTimelineRevision(reference.sessionId);
    let entered, release;
    const planning = new Promise(resolve => { entered = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    f.run(async () => {
      entered();
      await held;
      return { text: JSON.stringify({ kind: "discussion", reply: "协调答复", items: [] }) };
    });
    const operation = f.application.sendMessage(reference.sessionId, "请协调处理", {
      idempotencyKey: admitted.delivery.deliveryId,
      source: { type: "desktop", deliveryId: admitted.delivery.deliveryId }, options: { agentTask: admitted.task }
    });
    try {
      await planning;
      const delivery = f.store.getMessageDelivery(admitted.delivery.deliveryId);
      assert.equal(delivery.status, "processing");
      assert.equal(delivery.providerTurnId, `coordination:${admitted.delivery.deliveryId}`);
      assert.equal(f.store.getSessionTurn(reference.sessionId, reference.bindingId, delivery.providerTurnId).execution_status, "running");
      const message = f.store.getSessionItem(reference.sessionId, admitted.delivery.messageId);
      assert.equal(message.status, "running");
      assert.equal(JSON.parse(message.rawMetadataJSON).userMessageStatus, "processing");
      assert.equal(message.turnId, delivery.providerTurnId);
      assert.ok(f.store.sessionTimelineRevision(reference.sessionId) > revision);
      assert.equal(f.store.getMessageDelivery("delivery:still-queued").status, "queued");
      assert.equal(f.store.getMessageDelivery("delivery:still-queued").providerTurnId, null);
      assert.ok(f.events.some(event => event.type === "SessionCoordinationStarted"));
    } finally {
      release();
      await operation;
    }
    assert.equal(f.store.getMessageDelivery(admitted.delivery.deliveryId).status, "completed");
  });
});

test("restricted coordination bypasses all native tools and sends on both no-tools Providers", async t => {
  for (const provider of ["codex-app-server", "claude-sdk"]) await t.test(provider, async t => {
    const f = await restrictedFixture(t, provider);
    f.output(f.instruction());
    const receipt = await f.application.sendMessage(f.source.sessionId, "只有一行的小修复也请开发", { idempotencyKey: "instruction-one" });
    assert.equal(receipt.executionMode, "coordination");
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].executionPolicy, "no-tools");
    assert.equal(f.requests[0].permissionProfile, "read-only");
    assert.equal(f.requests[0].allowProviderFallback, false);
    assert.equal(f.requests[0].priority, "interactive");
    assert.equal(f.requests[0].preferredProviderId, provider);
    assert.equal((await f.coordinator.listForParent(f.parent.id)).length, 1);
    assert.equal(f.terminals[0].status, "completed");
    assert.equal(f.events.at(-1).payload.hasAgentMessage, false);
    assert.ok(f.events.at(-1).payload.progressBatchId);
    assert.equal(f.events.at(-1).payload.item, undefined);
    await f.application.sendMessage(f.source.sessionId, "retry", { idempotencyKey: "instruction-one" });
    assert.equal(f.requests.length, 1);
    assert.equal((await f.coordinator.listForParent(f.parent.id)).length, 1);
  });
});

test("queued coordination publishes processing before the planner finishes on every supported Provider", async t => {
  for (const provider of ["codex-app-server", "claude-sdk"]) await t.test(provider, async t => {
    const f = await restrictedFixture(t, provider, true, { durableStore: true });
    const eventStore = projectWorkspaceTestStore(f.store);
    const publications = [];
    const noop = () => {};
    const publisher = createProductEventPublisher({
      store: eventStore, afterCommit: callback => f.store.afterCommit(callback), eventLog: {
        append(event) { publications.push(event); return { id: publications.length, ...event }; }
      }, sseClients: new Set(),
      now: () => new Date().toISOString(), getClientDeviceGateway: () => null,
      scheduleStateSyncPublish: noop, requestTaskSummary: noop, notifySessionEventListeners: noop,
      publishDshSessionEvent: noop, handleScheduledWorkEvent: noop,
      reconcileCompletedCollaborationProject: noop, reconcileConflictResolutionSession: noop
    });
    const operationId = "message:coordination-progress", messageId = "user:coordination-progress";
    f.store.enqueueAgentTask({ operationId, agentId: f.role.agentId, sessionId: f.source.sessionId,
      kind: "user", priority: 10, text: "先讨论方案", source: { type: "desktop", messageId } });
    const task = f.store.claimAgentTask(operationId);
    await publisher.emitEvent("AgentWorkPreparing", { task }, { sessionId: f.source.sessionId });
    const messageState = () => JSON.parse(f.store.getSessionItem(f.source.sessionId, messageId).rawMetadataJSON).userMessageStatus;
    assert.equal(messageState(), "preparing");
    let release, entered;
    const held = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    f.run(async () => { entered(); await held; return { text: JSON.stringify({ kind: "discussion", reply: "答复", items: [] }) }; });
    const pending = f.application.sendMessage(f.source.sessionId, "先讨论方案", {
      idempotencyKey: "progress", options: { agentTask: task }, source: task.source
    });
    await started;
    try {
      await publisher.replayPending();
      assert.equal(messageState(), "processing");
      const event = publications.find(event => event.type === "AgentWorkStarted");
      assert.equal(event.payload.task.targetTurnId, "coordination:progress");
      assert.equal(event.payload.task.source.messageId, messageId);
      assert.equal(f.store.getSessionTurn(f.source.sessionId, f.source.providerBindingId, "coordination:progress").execution_status, "running");
      assert.equal(publications.some(event => event.type === "SessionCoordinationCompleted"), false);
    } finally {
      release();
      await pending;
    }
    assert.equal(f.terminals[0].status, "completed");
    await f.application.sendMessage(f.source.sessionId, "retry", { idempotencyKey: "progress" });
    await publisher.replayPending();
    assert.equal(publications.filter(event => event.type === "AgentWorkStarted").length, 1);

  });
});

test("discussion remains responsive without dispatching; unsafe command cannot escape", async t => {
  const f = await restrictedFixture(t);
  const receipt = await f.application.sendMessage(f.source.sessionId, "先讨论方案", { idempotencyKey: "discussion" });
  assert.equal((await f.coordinator.listForParent(f.parent.id)).length, 0);
  assert.equal(f.store.getSessionItem(f.source.sessionId, `${receipt.turnId}:result`).text, "讨论答复");
  assert.equal((await f.turns.state(f.reference())).status, "enforced");
  await assert.rejects(f.application.executeCommand(f.source.sessionId, { name: "review", arguments: "" }), { code: "COORDINATION_COMMAND_DENIED" });
});

test("unsupported runtime and image inputs fail closed before any planner or native send", async t => {
  const f = await restrictedFixture(t, "openclacky", false);
  await assert.rejects(f.application.sendMessage(f.source.sessionId, "开发"), { code: "COORDINATION_ISOLATION_UNSUPPORTED" });
  assert.equal(f.requests.length, 0);
  assert.equal((await f.turns.state(f.reference())).status, "unsupported");
  (await assert.rejects(async () => (await f.turns.assertCanEnable({ ...f.parent, legacy_session_id: f.source.sessionId })), { code: "COORDINATION_ISOLATION_UNSUPPORTED" }));
  const supported = await restrictedFixture(t);
  await assert.rejects(supported.application.sendMessage(supported.source.sessionId, { text: "看图开发", images: [{}] }), { code: "COORDINATION_IMAGE_UNSUPPORTED" });
  assert.equal(supported.requests.length, 0);
});

test("invalid plan, runtime isolation error and failed admission never fall back or blindly retry", async t => {
  for (const kind of ["invalid", "runtime", "admission"]) await t.test(kind, async t => {
    const f = await restrictedFixture(t);
    if (kind === "invalid") f.output({ kind: "discussion", reply: "I did it", items: [f.instruction().items[0]] });
    if (kind === "runtime") f.run(async () => { throw Object.assign(new Error("Runtime tool config unverified"), { code: "BACKGROUND_NO_TOOLS_RUNTIME_UNVERIFIED" }); });
    if (kind === "admission") f.output({ ...f.instruction(), items: [{ ...f.instruction().items[0], agentId: "foreign-role" }] });
    const receipt = await f.application.sendMessage(f.source.sessionId, "开发", { idempotencyKey: "failure" });
    assert.equal(f.terminals[0].status, "failed");
    assert.equal(f.store.getSessionTurn(f.source.sessionId, f.source.providerBindingId, receipt.turnId).execution_status, "failed");
    assert.equal((await f.coordinator.listForParent(f.parent.id)).length, 0);
    await f.application.sendMessage(f.source.sessionId, "retry", { idempotencyKey: "failure" });
    assert.equal(f.requests.length, 1);
  });
});

test("mode toggle during planning fences stale decisions and never restores writable execution", async t => {
  const f = await restrictedFixture(t);
  f.run(async () => {
    (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: false }));
    return { text: JSON.stringify(f.instruction()) };
  });
  await f.application.sendMessage(f.source.sessionId, "开发", { idempotencyKey: "toggle-race" });
  assert.equal(f.terminals[0].status, "failed");
  assert.match(f.events.at(-1).payload.item.text, /策略|开关/);
  assert.equal((await f.coordinator.listForParent(f.parent.id)).length, 0);
});

test("stop aborts only the host planner; an unresolved original execution is not replayed", async t => {
  const f = await restrictedFixture(t);
  const started = Promise.withResolvers();
  f.run(input => new Promise((resolve, reject) => {
    input.signal.addEventListener("abort", () => reject(new Error("Stopped")), { once: true });
    started.resolve();
  }));
  const pending = f.application.sendMessage(f.source.sessionId, "开发", { idempotencyKey: "cancel" });
  await started.promise;
  assert.equal((await f.application.interrupt(f.source.sessionId)).coordination, true);
  await pending;
  assert.equal(f.terminals[0].status, "cancelled");
  assert.equal((await f.coordinator.listForParent(f.parent.id)).length, 0);
  const ref = f.reference();
  f.store.upsertSessionTurn({ sessionId: ref.sessionId, bindingId: ref.bindingId, routingVersion: ref.routingVersion,
    turnId: "coordination:crash", executionStatus: "running" });
  await assert.rejects(f.application.sendMessage(f.source.sessionId, "retry", { idempotencyKey: "crash" }), { code: "COORDINATION_OUTCOME_UNCERTAIN" });
});

test("native admission lease prevents an enable racing the ordinary send boundary", async t => {
  const f = await restrictedFixture(t);
  (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: false }));
  const { release } = await f.turns.admitMessage(f.reference());
  (await assert.rejects(async () => (await f.turns.assertCanEnable({ ...f.parent, legacy_session_id: f.source.sessionId })), { code: "COORDINATION_SWITCH_BUSY" }));
  (await assert.rejects(async () => (await f.turns.admitMessage(f.reference())), { code: "SESSION_BUSY" }));
  release();
  (await f.turns.assertCanEnable({ ...f.parent, legacy_session_id: f.source.sessionId }));
  (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: true }));
  assert.equal((await f.turns.admitMessage(f.reference())).coordinated, true);
});

test("host tool policy denies before catalog, skill gateway or discovery can execute", async () => {
  const host = new ToolHostService({ resolveInvocation: input => input, registry: {}, catalog: { entry: () => null, execute() { assert.fail("must not execute"); } },
    skillMcpGateway: { execute() { assert.fail("must not execute MCP"); } } });
  host.assertExecutionAllowed = () => { throw Object.assign(new Error("blocked"), { code: "COORDINATION_NATIVE_TOOL_DENIED" }); };
  for (const tool of ["corptie_tool_catalog_search", "corptie_tool_call", "arbitrary-shell", "corptie_child_create"]) {
    await assert.rejects(host.execute({ tool }), { code: "COORDINATION_NATIVE_TOOL_DENIED" });
  }
});

for (const provider of ["codex-app-server", "claude-sdk", "openclacky"]) test(`stale cleanup decisions cannot bypass delivery (${provider})`, async t => {
  const f = await restrictedFixture(t, provider);
  const child = f.child("Undelivered_child");
  const composition = createWorkerSessionExecutionComposition({ store: projectWorkspaceTestStore(f.store), projectService: f.projectService,
    inspectWorkerSessionWorktree: async () => ({ status: "none", worktree: null }), removeWorkerSessionDeletionWorktree: async () => ({}),
    sessionApplicationService: { deleteSessionForWorkerSessionDeletion: async () => { assert.fail("must wait for user"); } }, artifactService: {}, emitEvent() {},
    ensureWorkerSessionWorkspace: async () => ({}) });
  f.coordinator.deletion = composition.taskDeletionService;
  const inspectDiscard = composition.taskDeletionService.inspect.bind(composition.taskDeletionService);
  composition.taskDeletionService.inspect = async (...args) => ({ ...await inspectDiscard(...args), risks: [{ code: "NOT_DELIVERED_TO_PARENT" }] });
  f.output({ kind: "cleanup", reply: "preserve then reclaim", items: [{ action: "delete", workerSessionId: child.id,
    title: "", text: "先保全源码并合入然后回收", agentId: "", deletion: { stopRunning: true } }] });
  const receipt = await f.application.sendMessage(f.source.sessionId, "先保全合入再回收", { idempotencyKey: "old-cleanup" });
  const turn = f.store.getSessionTurn(f.source.sessionId, f.source.providerBindingId, receipt.turnId);
  assert.equal(f.terminals[0].status, "completed");
  assert.equal(turn.execution_status, "completed");
  assert.equal((await composition.childTaskDiscardService.pendingNotices()).length, 1);
  assert.equal(f.store.getWorkerSession(child.id).deletion_status, null);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_deletion_operations").n, 0);
});

test("mailbox source can trigger authorized follow-up; completed coordination replies advance unread semantics", async t => {
  const f = await restrictedFixture(t);
  f.output(f.instruction());
  await f.application.sendMessage(f.source.sessionId, "子任务执行结果通知", { idempotencyKey: "report", source: { type: "mailbox_event" } });
  assert.equal(f.terminals[0].status, "completed");
  assert.equal((await f.coordinator.listForParent(f.parent.id)).length, 1);
  assert.equal(eventHasAgentMessage({ type: "SessionCoordinationCompleted", payload: { hasAgentMessage: true } }), true);
  assert.equal(f.requests[0].priority, "background");
  assert.equal(eventHasAgentMessage({ type: "SessionCoordinationCompleted", payload: {} }), false);
});

test("host planning exposes running/stop state and hands discussion back when normal mode resumes", async t => {
  const f = await restrictedFixture(t);
  f.run(async () => {
    const live = f.store.getSession(f.source.sessionId);
    assert.equal(live.status, "running");
    assert.equal(live.capabilities.canInterrupt, true);
    assert.match(live.external.activeTurnId, /^coordination:/);
    return { text: JSON.stringify({ kind: "discussion", reply: "讨论中新增的要求", items: [] }) };
  });
  await f.application.sendMessage(f.source.sessionId, "讨论", { idempotencyKey: "handoff" });
  const settled = f.store.getSession(f.source.sessionId);
  assert.equal(settled.status, "complete");
  assert.equal(settled.capabilities.canInterrupt, false);
  assert.match((await f.turns.handoffContext(f.reference())).prompt, /讨论中新增的要求/);
  assert.ok(Buffer.byteLength((await f.turns.handoffContext(f.reference())).prompt) <= 4096);
});

test("cosmetic title updates do not cancel dispatch but off-on toggles invalidate the old plan", async t => {
  for (const toggle of [false, true]) await t.test(String(toggle), async t => {
    const f = await restrictedFixture(t);
    f.run(async () => {
      (await f.projectService.updateWorkerSession(f.parent.id, { title: "新标题" }));
      if (toggle) {
        (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: false }));
        (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: true }));
      }
      return { text: JSON.stringify(f.instruction()) };
    });
    await f.application.sendMessage(f.source.sessionId, "开发", { idempotencyKey: "policy" });
    assert.equal(f.terminals[0].status, toggle ? "failed" : "completed");
    assert.equal((await f.coordinator.listForParent(f.parent.id)).length, toggle ? 0 : 1);
  });
});

for (const providerId of ["codex-app-server", "claude-code"]) test(`workspace contention waits for a job event before creating a child (${providerId})`,async t=>{
  const f=await fixture(t,providerId), original=f.collaboration.createWorkerSessionAndSession.bind(f.collaboration);
  let busy=true,calls=0;
  f.collaboration.createWorkerSessionAndSession=async(...args)=>{calls++;if(busy)throw Object.assign(new Error('Parent workspace busy'),{code:'TASK_HIERARCHY_BUSY'});return original(...args);};
  const accepted=(await f.coordinator.acceptDispatch(f.source,{items:[f.item('workspace')]}));
  const id=accepted.dispatches[0].dispatchId;
  await f.drainEffects();
  assert.equal((await f.coordinator.get(id)).status,'waiting_workspace');assert.equal((await f.coordinator.get(id)).target_worker_session_id,null);
  assert.equal(calls,1);busy=false;(await f.coordinator.onRuntimeEvent('WorktreeIntegrationJobChanged',{job:{status:'completed'}}));
  await f.drainEffects();
  assert.equal((await f.coordinator.get(id)).status,'queued');assert.ok((await f.coordinator.get(id)).target_worker_session_id);assert.equal(calls,2);assert.equal(f.starts.length,1);
});

test("generated summary projection changes cannot reject an otherwise unchanged parent creation",async t=>{
 for(const provider of ["codex-app-server","claude-sdk","openclacky"]) await t.test(provider,async t=>{
  const f=await fixture(t,provider),original=f.collaboration.revalidate.bind(f.collaboration);let injected=false;
  f.collaboration.revalidate=async(...args)=>{
   const result=await original(...args);
   if(!injected){injected=true;f.store.db.run(
    "UPDATE logical_sessions SET user_summary_json=?,ownership_revision=ownership_revision+1 WHERE session_kind='worker' AND logical_session_id=?",
    [JSON.stringify({state:'stale',content:{focus:'Projection changed'}}),f.parent.id]);}
   return result;
  };
  const accepted=(await f.coordinator.acceptDispatch(f.source,{items:[f.item('summary')]}));
  await f.coordinator.runDispatch(accepted.dispatches[0].dispatchId);
  assert.equal((await f.coordinator.get(accepted.dispatches[0].dispatchId)).status,'queued');assert.equal(f.starts.length,1);
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM logical_sessions WHERE session_kind='worker' AND parent_logical_session_id=?",[f.parent.id]).n,1);
 });
});

for(const provider of ['codex-app-server','claude-sdk','openclacky']) test(`dispatch blockage remains state-only and a cancelled child can receive new instructions (${provider})`,async t=>{
 const {createRuntimeAgentWorkQueue}=await import('../src/runtime/runtimeAgentWorkQueue.mjs');
 const f=await fixture(t,provider,true);
 const accepted=(await f.coordinator.acceptDispatch(f.source,{items:[f.item('blocked-report')]}));
 const id=accepted.dispatches[0].dispatchId;await f.coordinator.runDispatch(id);
 const dispatch=(await f.coordinator.get(id)),child=f.store.getWorkerSession(dispatch.target_worker_session_id),childSession=child.legacy_session_id;
 const logical=f.store.getLogicalSessionByLegacySessionId(childSession).logicalSessionId;
 f.store.db.run("UPDATE sessions SET status='cancelled' WHERE id=?",[childSession]);
 f.store.db.run("UPDATE sessions SET status='complete' WHERE id=?",[f.source.sessionId]);
 let sends=0;
 const queue=createRuntimeAgentWorkQueue({store:projectWorkspaceTestStore(f.store),collaborationCore:f.core,sessionMailbox:f.mailbox,
  sessionChannelService:{},collaborationDispatcher:{},workspaceContinuationCoordinator:{recordWorkStarted(){},recordWorkSettled(){},recordWorkRequeued(){},assertProjectTarget(){}},
  inspectCollaborationSession:async()=> 'idle',resolveCollaborationDeliveryRoute:async()=>{},scheduleAgentWorkDrain(){},dispatchSessionChannelDelivery:async()=>{},
  sendUnifiedSessionMessage:async()=>{sends++;return {result:{turnId:'turn:new'}};},
  emitEvent:async (type,payload)=>(await f.coordinator.onRuntimeEvent(type,payload)),
  syncSessionChannelDeliveriesIntoAgentWorkQueue:async()=>{},syncCollaborationDeliveriesIntoAgentWorkQueue:async()=>{}});
 (await f.mailbox.setPaused(logical,true));queue.registerRuntimeQueuedWork(childSession,dispatch.operation_id);
 for(let i=0;i<3;i++){await queue.drainAgentWork(childSession);await f.drainEvents();}
 assert.equal(sends,0);assert.equal((await f.coordinator.get(id)).status,'blocked');assert.equal((await f.coordinator.get(id)).error_code,'MAILBOX_PAUSED');
 assert.equal((await f.mailbox.get(logical,dispatch.mailbox_message_id)).dispatchBlock.code,'MAILBOX_PAUSED');
 (await f.coordinator.flushReports());
 let reports=f.store.selectAll("SELECT * FROM session_mailbox_messages WHERE recipient_session_id='session:parent'");
 assert.equal(reports.length,0);
 assert.equal(f.store.listWorkerSessionCoordinationDispatches(f.parent.id)[0].errorMessage,'接收会话的邮箱已暂停自动处理。');
 (await f.coordinator.flushReports());assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_mailbox_messages WHERE recipient_session_id='session:parent'").n,0);
 (await f.mailbox.setPaused(logical,false));await queue.drainAgentWork(childSession);await f.drainEvents();
 assert.equal(sends,1);assert.equal((await f.coordinator.get(id)).status,'running');assert.equal((await f.coordinator.get(id)).error_code,null);
 assert.equal(f.store.getAgentTask(dispatch.operation_id).source.dispatchBlock,undefined);

});

test('ordinary child mailbox failures retain their state without generating parent messages',async t=>{
 const f=await fixture(t);
 const admitted=(await f.coordinator.acceptDispatch(f.source,{items:[f.item('ordinary-report')]}));
 await f.coordinator.runDispatch(admitted.dispatches[0].dispatchId);
 const child=f.store.getWorkerSession((await f.coordinator.get(admitted.dispatches[0].dispatchId)).target_worker_session_id);
 const logical=f.store.getLogicalSessionByLegacySessionId(child.legacy_session_id).logicalSessionId;
 const message=(await f.mailbox.receiveEvent({recipientSessionId:logical,sourceType:'background',sourceId:'direct-parent-message',intent:'action_required',
  body:'New instruction',idempotencyKey:'direct-parent-message',authorization:{ownerLogicalSessionId:logical,sourceId:'direct-parent-message',sourceSessionId:'session:parent'}}));
 const raw=(await f.mailbox.raw(logical,message.messageId)),project=f.store.getAgentTask(raw.operation_id);
 const blocked=f.store.updateAgentTask(project.operationId,{lastError:'工作区有冲突',source:{...project.source,
  dispatchBlock:{code:'WORKTREE_CONFLICT_OR_RECOVERY',message:'工作区有冲突',kind:'waiting'}}});
 (await f.mailbox.reportDispatchBlock(blocked));(await f.mailbox.reportDispatchBlock(blocked));
 const reports=f.store.selectAll("SELECT * FROM session_mailbox_messages WHERE recipient_session_id='session:parent'");
 assert.equal(reports.length,0);
 assert.equal(f.store.getAgentTask(project.operationId).source.dispatchBlock.reportMessageId,undefined);
 const other=f.store.createWorkerSession({projectId:f.project.id,title:'Unrelated_parent',mainAgentId:f.role.agentId});f.open('unrelated-origin',other.id);
 const wrong=(await f.mailbox.receiveEvent({recipientSessionId:logical,sourceType:'background',sourceId:'wrong-origin',intent:'action_required',body:'Another instruction',
  idempotencyKey:'wrong-origin',authorization:{ownerLogicalSessionId:logical,sourceId:'wrong-origin',sourceSessionId:other.id}}));
 const wrongProject=f.store.getAgentTask((await f.mailbox.raw(logical,wrong.messageId)).operation_id);
 (await f.mailbox.reportDispatchBlock(f.store.updateAgentTask(wrongProject.operationId,{source:{...wrongProject.source,dispatchBlock:{code:'MAILBOX_PAUSED',message:'Paused',kind:'paused'}}})));
 assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_mailbox_messages WHERE recipient_session_id=?",[other.id]).n,0);
 assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_mailbox_messages WHERE recipient_session_id='session:parent'").n,0);
});

const readQuery = (tool, fields = {}) => ({ tool, workerSessionId: null, sessionId: null, query: null,
  cursor: null, messageId: null, offset: 0, limit: 6, ...fields });
function historyItem(f, sessionId, id, text, createdAt = '2026-11-01T00:00:00.000Z') {
  f.store.upsertTimelineItemProjection(sessionId, { id, turnId: `turn:${id}`, type: 'agentMessage',
    presentationRole: 'final_answer', text, status: 'completed', createdAt });
}

for (const provider of ['codex-app-server', 'claude-sdk']) test(`parent reads child history and summarizes without delegating (${provider})`, async t => {
  const f = await restrictedFixture(t, provider), child = f.child('历史查询');
  const meta = f.open('history-reader', child.id);
  historyItem(f, meta.sessionId, 'history-answer', '已完成接口设计与八项任务划分');
  f.run(async input => {
    assert.equal(input.executionPolicy, 'no-tools'); assert.equal(input.permissionProfile, 'read-only');
    assert.equal(input.allowProviderFallback, false);
    const context = JSON.parse(input.prompt);
    assert.equal(Object.hasOwn(context, 'notificationOnly'), false);
    if (!context.readResults.length) return { text: JSON.stringify({ kind: 'read', reply: '', items: [],
      queries: [readQuery('read_messages', { workerSessionId: child.id, sessionId: meta.sessionId, query: '任务划分' })] }) };
    assert.match(context.readResults[0].result.items[0].text, /八项任务划分/);
    return { text: JSON.stringify({ kind: 'discussion', reply: '子任务已完成接口设计与八项任务划分。', items: [], queries: [] }) };
  });
  await f.application.sendMessage(f.source.sessionId, '汇总子任务目前的结果', { idempotencyKey: 'read-summary', source: { type: 'mailbox_event' } });
  assert.equal(f.terminals[0].status, 'completed'); assert.equal(f.requests.length, 2);
  assert.equal((await f.coordinator.listForParent(f.parent.id)).length, 0); assert.equal(f.starts.length, 0);
  assert.equal(f.events.filter(e => e.type === 'SessionCoordinationRead').length, 1);
  assert.match(f.events.at(-1).payload.item.text, /八项任务划分/);
});

test('mailbox wakeup reads child results then dispatches the next authorized step', async t => {
  const f = await restrictedFixture(t), child = f.child('交付结果'), meta = f.open('delivery-read', child.id);
  historyItem(f, meta.sessionId, 'delivery-result', '规划已完成，可以启动开发');
  f.run(async input => {
    const ctx = JSON.parse(input.prompt);
    if (!ctx.readResults.length) return { text: JSON.stringify({ kind: 'read', reply: '', items: [],
      queries: [readQuery('read_message', { workerSessionId: child.id, sessionId: meta.sessionId, messageId: 'delivery-result' })] }) };
    assert.match(ctx.readResults[0].result.item.text, /规划已完成/);
    return { text: JSON.stringify(f.instruction()) };
  });
  await f.application.sendMessage(f.source.sessionId, '按已授权的规划继续实施', { idempotencyKey: 'read-dispatch', source: { type: 'mailbox_event' } });
  assert.equal(f.terminals[0].status, 'completed'); assert.equal((await f.coordinator.listForParent(f.parent.id)).length, 1);
});

test('read port scopes historical Sessions, searches long messages and preserves Unicode chunk offsets', async t => {
  const f = await restrictedFixture(t), child = f.child('历史记录');
  const old = f.open('old-history', child.id);
  const read = new CoordinationReadService({ store: projectWorkspaceTestStore(f.store), mailbox: f.mailbox });
  const execute = async query => (await read.execute(f.reference(), f.parent.id, query));
  const origin = f.reference().logicalSessionId;
  for (const [action, source] of [["create",origin],["amend","logical:later"]]) {
    f.store.db.run(`INSERT INTO session_coordination_dispatches
      (dispatch_id,source_session_id,parent_worker_session_id,source_role_id,idempotency_key,request_json,runtime_json,
       mode_at_admission,target_worker_session_id,created_at,updated_at) VALUES (?,?,?,?,?,?,'{}',1,?,?,?)`,
      [action,source,f.parent.id,f.role.agentId,action,JSON.stringify({action}),child.id,"now","now"]);
  }
  assert.equal((await execute(readQuery('list_children'))).items.find(item=>item.id===child.id).createdBySessionId,origin);
  assert.equal((await execute(readQuery('read_task',{workerSessionId:child.id}))).task.createdBySessionId,origin);
  historyItem(f, old.sessionId, 'long-history', '😀'.repeat(7000) + '定位命中尾部');
  historyItem(f, old.sessionId, 'literal-history', 'literal 10%_\\path');
  const sessions = await execute(readQuery('list_sessions', { workerSessionId: child.id }));
  assert.deepEqual(new Set(sessions.items.map(s => s.id)), new Set([old.sessionId]));
  const found = await execute(readQuery('read_messages', { workerSessionId: child.id, sessionId: old.sessionId, query: '定位命中' }));
  assert.equal(found.items.length, 1); assert.match(found.items[0].text, /定位命中尾部/);
  assert.ok(found.items[0].offset > 6000); assert.equal(found.items[0].textTruncated, true);
  const chunk = await execute(readQuery('read_message', { workerSessionId: child.id, sessionId: old.sessionId, messageId: 'long-history' }));
  assert.equal(chunk.nextOffset, 1600); assert.equal(Array.from(chunk.item.text).length, 1600);
  const next = await execute(readQuery('read_message', { sessionId: old.sessionId, messageId: 'long-history', offset: chunk.nextOffset }));
  assert.equal(next.nextOffset, 3200); assert.equal(Array.from(next.item.text).length, 1600);
  assert.equal((await execute(readQuery('read_messages', { sessionId: old.sessionId, query: '10%_\\path' }))).items.length, 1);
  const other = f.store.createWorkerSession({ projectId: f.project.id, title: '其他父任务', mainAgentId: f.role.agentId });
  const outside = f.open('outside-history', other.id), sibling = f.child('另一个子任务'), siblingSession = f.open('sibling-history', sibling.id);
  assert.equal((await execute(readQuery('read_task', { workerSessionId: other.id }))).task.id, other.id);
  assert.deepEqual((await execute(readQuery('list_sessions', {workerSessionId:other.id}))).items.map(row=>row.id), [outside.sessionId]);
  for (const query of [readQuery('read_checklist', {workerSessionId:other.id}),
    readQuery('read_messages', { sessionId: outside.sessionId }),
    readQuery('read_messages', { workerSessionId: child.id, sessionId: siblingSession.sessionId })]) {
    await assert.rejects(() => execute(query), e => /OUTSIDE_SCOPE/.test(e.code));
  }
  (await assert.rejects(async () => (await read.execute({ ...f.reference(), bindingId: 'stale' }, f.parent.id, readQuery('list_children'))), { code: 'COORDINATION_READ_SCOPE_INVALID' }));
  await assert.rejects(() => execute(readQuery('shell')), { code: 'COORDINATION_READ_TOOL_UNSUPPORTED' });
});

test('read pagination retains requested items without a byte cap and mailbox inspection never acknowledges messages', async t => {
  const f = await restrictedFixture(t), child = f.child('分页'), meta = f.open('page-history', child.id);
  const read = new CoordinationReadService({ store: projectWorkspaceTestStore(f.store), mailbox: f.mailbox });
  const execute = async query => (await read.execute(f.reference(), f.parent.id, query));
  for (let i = 0; i < 8; i++) historyItem(f, meta.sessionId, `page-${i}`, '汉'.repeat(800), `2026-11-01T00:00:0${i}.000Z`);
  let cursor = null; const seen = [];
  do {
    const result = await execute(readQuery('read_messages', { sessionId: meta.sessionId, limit: 6, cursor }));
    assert.ok(result.items.length <= 6);
    assert.equal(result.errorCode, undefined);
    seen.push(...result.items.map(i => i.id)); cursor = result.nextCursor;
  } while (cursor);
  assert.equal(new Set(seen).size, 8); assert.equal(seen.length, 8);
  const message = (await f.mailbox.receiveEvent({ recipientSessionId: 'session:parent', sourceType: 'background', sourceId: 'read-test',
    body: '只读邮箱测试', intent: 'response_required', idempotencyKey: 'read-test',
    authorization: { ownerLogicalSessionId: 'session:parent', sourceId: 'read-test' } }));
  const before = (await f.mailbox.raw('session:parent', message.messageId));
  assert.equal((await execute(readQuery('read_mailbox'))).messages.length, 1);
  assert.equal((await execute(readQuery('read_mailbox', { messageId: message.messageId }))).body, '只读邮箱测试');
  assert.deepEqual((await f.mailbox.raw('session:parent', message.messageId)), before);
});

test('read rounds are bounded, invalid tools cannot execute and policy changes fence follow-up dispatch', async t => {
  for (const mode of ['exhaustion', 'invalid', 'policy']) await t.test(mode, async t => {
    const f = await restrictedFixture(t);
    f.run(async input => {
      const ctx = JSON.parse(input.prompt);
      if(mode==='exhaustion' && f.requests.length>=4) return {text:JSON.stringify({kind:'discussion',reply:'已完成多轮查询',items:[],queries:[]})};
      if (mode === 'policy' && ctx.readResults.length) {
        (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: false }));
        return { text: JSON.stringify(f.instruction()) };
      }
      return { text: JSON.stringify({ kind: 'read', reply: '', items: [],
        queries: [readQuery(mode === 'invalid' ? 'write_file' : 'list_children')] }) };
    });
    await f.application.sendMessage(f.source.sessionId, '查询', { idempotencyKey: mode });
    assert.equal(f.terminals[0].status, mode==='exhaustion' ? 'completed' : 'failed'); assert.equal((await f.coordinator.listForParent(f.parent.id)).length, 0);
    const turn = f.store.getSessionTurn(f.source.sessionId, f.reference().bindingId, `coordination:${mode}`);
    if(mode==='exhaustion') {assert.equal(f.requests.length,4);return;}
    assert.match(turn.failure_json, new RegExp(mode === 'exhaustion' ? 'COORDINATION_READ_LIMIT' : mode === 'invalid' ? 'COORDINATION_PLAN_INVALID' : 'COORDINATION_POLICY_CHANGED'));
    assert.equal(f.requests.length, mode === 'exhaustion' ? 3 : mode === 'invalid' ? 1 : 2);
  });
});

for (const provider of ['codex-app-server', 'claude-sdk']) test(`coordination gives each model round its own deadline (${provider})`, async t => {
  let clock = 1000;
  const f = await restrictedFixture(t, provider, true, { now: () => clock });
  f.run(async input => {
    const count = JSON.parse(input.prompt).readResults.length;
    assert.equal(input.timeoutMs, 120000);
    clock += count === 0 ? 9000 : 60000;
    return { text: JSON.stringify(count === 0 ? { kind: 'read', reply: '', items: [], queries: [readQuery('read_task')] }
      : { kind: 'discussion', reply: '查询完成', items: [], queries: [] }) };
  });
  await f.application.sendMessage(f.source.sessionId, '汇总', { idempotencyKey: 'round-budgets', source: { type: 'mailbox_event' } });
  assert.equal(f.terminals[0].status, 'completed'); assert.equal(f.requests.length, 2);
  assert.ok(f.events.some(e => e.payload.stage === 'reading'));
});

test('model and total deadlines save read progress and yield to the existing queue', async t => {
  for (const mode of ['call', 'total']) await t.test(mode, async t => {
    let clock = 0;
    const f = await restrictedFixture(t, 'codex-app-server', true, { now: () => clock });
    let calls=0;f.run(async input => {
      if (++calls <= 2) {
        assert.equal(input.timeoutMs, 120000); clock += 110000;
        return { text: JSON.stringify({ kind: 'read', reply: '', items: [], queries: [readQuery('read_task')] }) };
      }
      assert.equal(input.timeoutMs, 80000);
      if (mode === 'total') clock += 80000;
      throw Object.assign(new Error('Timed out while waiting for the Codex ephemeral turn.'), { code: 'BACKGROUND_TIMEOUT' });
    });
    const receipt=await f.application.sendMessage(f.source.sessionId, '查询后继续', { idempotencyKey: 'time-' + mode });
    assert.equal(f.terminals[0].status, 'completed'); assert.equal(f.requests.length, 3);
    const turn = f.store.getSessionTurn(f.source.sessionId, f.reference().bindingId, 'coordination:time-' + mode);
    assert.equal(turn.failure_json,null);
    const operation=f.store.getAgentTask(receipt.continuation.operationId);
    assert.equal(operation.status,'queued');assert.equal(operation.priority,10);
    assert.equal(operation.source.coordinationContinuation.successfulReads,2);
    assert.equal(operation.source.coordinationContinuation.message,'查询后继续');
    assert.equal((await f.coordinator.listForParent(f.parent.id)).length,0);

  });
});

test('model waiting warning uses existing activity status and timer is cleared on settlement', async t => {
  const timers = [], cleared = [];
  const f = await restrictedFixture(t, 'codex-app-server', true, {
    schedule: (callback, ms) => { const timer = { callback, ms }; timers.push(timer); return timer; },
    cancelTimer: timer => cleared.push(timer)
  });
  f.run(async () => {
    assert.equal(timers[0].ms, 20000); timers[0].callback();
    assert.equal(f.store.getSession(f.source.sessionId).activityStatus, '正在等待模型返回，可停止');
    return { text: JSON.stringify({ kind: 'discussion', reply: '好了', items: [] }) };
  });
  await f.application.sendMessage(f.source.sessionId, '讨论', { idempotencyKey: 'warning' });
  assert.deepEqual(cleared, timers); assert.equal(f.store.getSession(f.source.sessionId).activityStatus, null);
});

test('interrupt after child queries prevents subsequent admission without retry', async t => {
  const f = await restrictedFixture(t);
  f.run(async input => {
    if (!JSON.parse(input.prompt).readResults.length) return { text: JSON.stringify({ kind: 'read', reply: '', items: [], queries: [readQuery('read_task')] }) };
    await f.turns.interrupt(f.reference());
    return { text: JSON.stringify(f.instruction()) };
  });
  await f.application.sendMessage(f.source.sessionId, '查询后执行', { idempotencyKey: 'stop-after-read' });
  assert.equal(f.terminals[0].status, 'cancelled'); assert.equal(f.requests.length, 2);
  assert.equal((await f.coordinator.listForParent(f.parent.id)).length, 0);
});

for(const provider of ['codex-app-server','claude-sdk','openclacky']) test(`cross-turn creation reuses pending receipt and reports changed definition (${provider})`,async t=>{
 const f=await fixture(t,provider);
 const first=(await f.coordinator.acceptDispatch(f.source,{items:[f.item('pending-slot')]}));
 const id=first.dispatches[0].dispatchId;
 (await f.coordinator.update(id,{status:'waiting_workspace',error_code:'TASK_HIERARCHY_BUSY'}));
 const same={...f.item('pending-slot'),idempotencyKey:'another-turn'};
 const repeated=(await f.coordinator.acceptDispatch(f.source,{items:[same]}));
 assert.equal(repeated.dispatches[0].dispatchId,id);assert.equal(repeated.dispatches[0].reused,true);
 const changed=(await f.coordinator.acceptDispatch(f.source,{items:[{...same,idempotencyKey:'third-turn',
  text:'Different instruction'}]}));
 assert.equal(changed.dispatches[0].dispatchId,id);assert.equal(changed.dispatches[0].definitionChanged,true);
 assert.match(changed.dispatches[0].reuseMessage,/未覆盖/);
 assert.equal(f.store.selectOne('SELECT COUNT(*) AS n FROM session_coordination_dispatches WHERE parent_worker_session_id=?',[f.parent.id]).n,1);
 assert.equal((await f.coordinator.get(id)).status,'waiting_workspace');
});

test('legacy pending duplicates restored concurrently create only one child and one mailbox instruction',async t=>{
 const f=await fixture(t),first=(await f.coordinator.acceptDispatch(f.source,{items:[f.item('legacy-duplicate')]}));
 const original=first.dispatches[0].dispatchId;
 // Simulate records created by the old release, before cross-turn reuse existed.
 f.store.db.run(`UPDATE session_coordination_dispatches SET status='waiting_workspace',created_at='2026-01-01T00:00:00Z' WHERE dispatch_id=?`,[original]);
 f.store.db.run(`INSERT INTO session_coordination_dispatches
  (dispatch_id,source_session_id,parent_worker_session_id,source_role_id,idempotency_key,request_json,runtime_json,mode_at_admission,status,created_at,updated_at)
  SELECT 'dispatch:legacy-duplicate',source_session_id,parent_worker_session_id,source_role_id,'legacy-second-key',request_json,runtime_json,mode_at_admission,'waiting_workspace','2026-01-02T00:00:00Z',updated_at
  FROM session_coordination_dispatches WHERE dispatch_id=?`,[original]);
 await Promise.all([(await f.coordinator.runDispatch(original)),(await f.coordinator.runDispatch('dispatch:legacy-duplicate'))]);
 assert.equal(f.starts.length,1);
 assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM logical_sessions WHERE session_kind='worker' AND parent_logical_session_id=?",[f.parent.id]).n,1);
 assert.equal((await f.coordinator.get('dispatch:legacy-duplicate')).status,'cancelled');
 assert.equal((await f.coordinator.get('dispatch:legacy-duplicate')).error_code,'TASK_CREATION_DUPLICATE');
 assert.match((await f.coordinator.get('dispatch:legacy-duplicate')).error_message,new RegExp(original));
 assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_mailbox_messages WHERE json_extract(authorization_json,'$.purpose')='child_instruction'").n,1);
 const canonical=(await f.coordinator.get(original));(await f.coordinator.update(original,{status:'completed'}));
 const repeated=(await f.coordinator.acceptDispatch(f.source,{items:[{...f.item('legacy-duplicate'),idempotencyKey:'retry-after-completion'}]}));
 assert.equal(repeated.dispatches[0].targetWorkerSessionId,canonical.target_worker_session_id);assert.equal(repeated.dispatches[0].reused,true);
 assert.equal(f.starts.length,1);
});

test('distinct creation slots and separate parents still create independently',async t=>{
 const f=await fixture(t);
 const accepted=(await f.coordinator.acceptDispatch(f.source,{items:[f.item('independent-a'),f.item('independent-b')]}));
 await Promise.all((await Promise.all(accepted.dispatches.map(async row=>(await f.coordinator.runDispatch(row.dispatchId))))));
 assert.equal(f.starts.length,2);assert.notEqual(accepted.dispatches[0].dispatchId,accepted.dispatches[1].dispatchId);
});

test('progress batch persists one stable card across dispatch updates and coalesces reuse of a child',async t=>{
 const f=await fixture(t);
 const accepted=(await f.coordinator.acceptDispatch(f.source,{items:[f.item('progress')]},{sourceTurnId:'parent-turn:one'}));
 const dispatch=accepted.dispatches[0].dispatchId;await f.coordinator.runDispatch(dispatch);
 const service=f.coordinator.progress,first=await service.refresh(accepted.batchId);
 assert.equal(first.total,1);assert.equal(first.counts.queued,1);
 const id='coordination-progress:'+accepted.batchId;
 const original=f.store.getSessionItem(f.source.sessionId,id);
 assert.ok(original);const beforeRevision=first.revision;
 (await f.coordinator.update(dispatch,{status:'running'}));
 const second=await service.refresh(accepted.batchId);assert.equal(second.revision,beforeRevision+1);
 assert.equal(second.items[0].assignmentId,first.items[0].assignmentId);
 assert.equal(f.store.getSessionItem(f.source.sessionId,id).createdAt,original.createdAt);
 assert.equal((await service.refresh(accepted.batchId)).revision,second.revision);
 const child=(await f.coordinator.get(dispatch)).target_worker_session_id;
 const sent=(await f.coordinator.acceptDispatch(f.source,{items:[{action:'send',workerSessionId:child,text:'补充同一批要求',idempotencyKey:'progress-send'}]},
  {sourceTurnId:'parent-turn:two',batchId:accepted.batchId}));
 assert.equal((await service.refresh(accepted.batchId)).total,1);assert.equal(sent.batchId,accepted.batchId);
 assert.equal((await service.page('session:parent',accepted.batchId)).items.length,1);
 const other=f.store.createWorkerSession({projectId:f.project.id,title:'Other',mainAgentId:f.role.agentId}),meta=f.open('foreign-progress',other.id);
 await assert.rejects(()=>service.page(meta.sessionId,accepted.batchId),{code:'COORDINATION_PROGRESS_NOT_FOUND'});
});

test('ordinary child mailbox reports update progress without adding a parent reply; direct user answers remain visible',async t=>{
 const f=await restrictedFixture(t);
 const accepted=(await f.coordinator.acceptDispatch(f.source,{items:[f.item('quiet-report')]},{sourceTurnId:'quiet-batch'}));
 const id=accepted.dispatches[0].dispatchId;await f.coordinator.runDispatch(id);
 const row=(await f.coordinator.get(id)),child=f.store.getWorkerSession(row.target_worker_session_id);
 f.output({kind:'discussion',reply:'这一轮报告已核实',items:[],queries:[],presentation:'progress',batchId:accepted.batchId,
  progressUpdates:[{workerSessionId:child.id,summary:'接口已实现，等待联调'}],focus:'继续其他独立开发',decision:''});
 await f.application.sendMessage(f.source.sessionId,'子任务报告',{idempotencyKey:'quiet-report',source:{type:'mailbox_event',coordinationDispatchId:id,coordinationPurpose:'parent_report'}});
 assert.equal(f.terminals[0].status,'completed');assert.equal(f.events.at(-1).payload.hasAgentMessage,false);
 assert.equal(f.events.at(-1).payload.item,undefined);
 const progress=(await f.coordinator.progress.refresh(accepted.batchId));assert.equal(progress.items[0].summary,'接口已实现，等待联调');
 assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_items WHERE session_id=? AND type='agentMessage'",[f.source.sessionId]).n,0);
 f.output({kind:'discussion',reply:'这是对用户的回答',items:[]});
 await f.application.sendMessage(f.source.sessionId,'解释一下',{idempotencyKey:'direct-answer'});
 assert.equal(f.events.at(-1).payload.item.text,'这是对用户的回答');
});

test('separate batches keep their own execution receipt and scope amendments to assigned children',async t=>{
 const f=await fixture(t),one=(await f.coordinator.acceptDispatch(f.source,{items:[f.item('batch-one')]},{sourceTurnId:'one'}));
 await f.coordinator.runDispatch(one.dispatches[0].dispatchId);
 const child=(await f.coordinator.get(one.dispatches[0].dispatchId)).target_worker_session_id;
 (await f.coordinator.update(one.dispatches[0].dispatchId,{status:'completed'}));
 const two=(await f.coordinator.acceptDispatch(f.source,{items:[{action:'send',workerSessionId:child,text:'全新工作',idempotencyKey:'new-batch'}]},{sourceTurnId:'two'}));
 await f.coordinator.runDispatch(two.dispatches[0].dispatchId);
 assert.notEqual(one.batchId,two.batchId);
 assert.equal((await f.coordinator.progress.refresh(one.batchId)).counts.idle,1);
 assert.equal((await f.coordinator.progress.refresh(two.batchId)).counts.queued,1);
 const before=(await f.coordinator.progress.refresh(two.batchId));
 (await f.coordinator.progress.annotate(two.batchId,{updates:[{workerSessionId:'session:foreign',summary:'不可写入'}]}));
 assert.equal((await f.coordinator.progress.refresh(two.batchId)).items[0].summary,before.items[0].summary);
 assert.equal((await f.coordinator.progress.milestone(two.batchId,'delivered','delivery')),true);
 assert.equal((await f.coordinator.progress.milestone(two.batchId,'delivered','delivery')),false);
 assert.equal((await f.coordinator.progress.milestone(two.batchId,'accepted','accepted')),true);
 assert.equal((await f.coordinator.progress.milestone(two.batchId,'decision:one','需要用户决定')),true);
 assert.equal((await f.coordinator.progress.milestone(two.batchId,'decision:one','需要用户决定')),false);
 assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_items WHERE session_id=? AND id LIKE 'coordination-summary:%'",[f.source.sessionId]).n,1);
 const milestone=f.store.getItems(f.source.sessionId).find(item=>item.id.startsWith('coordination-summary:'));
 assert.equal(JSON.parse(milestone.rawMetadataJSON).coordinationEvent.kind,'decision');
});

for (const provider of ["codex-app-server","claude-sdk","openclacky"]) test(`${provider}: ordinary child result reaches the parent once even without a plan summary`, async t => {
  const f=await recoveryFixture(t,provider);
  const owner="session:parent", checklists=new ExecutionChecklistService({store:f.store});
  const plan=checklists.mutate(f.parent.id,{action:"create",operationId:"release",expectedRevision:0,
    steps:[{text:"Release website"},{text:"Confirm real login"}]},
    {logicalSessionId:owner,instructionId:"release",turnId:"original",bindingId:f.source.providerBindingId}).checklist;
  const child=f.child("Long_lived_client"); f.open("release",child.id);
  const accepted=await f.coordinator.acceptDispatch(f.source,{items:[{action:"send",workerSessionId:child.id,text:"Release website",idempotencyKey:"release:child"}]});
  const id=accepted.dispatches[0].dispatchId;
  checklists.repository.bindBatch(plan.planId,accepted.batchId);
  checklists.mutate(f.parent.id,{action:"assign",planId:plan.planId,itemId:plan.steps[0].stepId,dispatchId:id,
    operationId:"release:assign",expectedRevision:plan.revision},{logicalSessionId:owner});
  await f.coordinator.runDispatch(id);
  const row=await f.coordinator.get(id);
  const work=f.store.updateAgentTask(row.operation_id,{status:"running",targetTurnId:"turn:release-final"});
  const result="Release complete. Login unverified. "+"😀".repeat(1700);
  historyItem(f,work.sessionId,"release-final",result);
  historyItem(f,work.sessionId,"other-turn","Wrong turn: a later automatic checklist report","2026-11-02T00:00:00.000Z");
  f.store.upsertTimelineItemProjection(f.source.sessionId,{id:"while-working",turnId:"another-turn",type:"userMessage",
    text:"A different question",createdAt:new Date().toISOString()});
  await f.coordinator.onRuntimeEvent("AgentWorkCompleted",{task:f.store.updateAgentTask(work.operationId,{status:"completed"})});
  await f.coordinator.flushReports();
  await f.coordinator.flushReports();
  await f.coordinator.progress.refresh(accepted.batchId);
  const feedback=committedProductEvents(f.store).filter(([type,payload])=>
    type==="SessionCoordinationMilestone" && payload.item.id.startsWith("child-result:"));
  assert.equal(feedback.length,1);
  const [,payload,options]=feedback[0];
  assert.equal(options.sessionId,f.source.sessionId);
  assert.equal(f.store.selectOne("SELECT has_agent_message FROM session_events WHERE event_id=? AND session_id=?",
    [options.eventId,f.source.sessionId]).has_agent_message,1);
  const item=f.store.getSessionItem(f.source.sessionId,payload.item.id);
  const message=publicClientMessage(item);
  assert.equal(message.coordinationEvent.kind,"child_result");
  assert.equal(message.coordinationEvent.phase,"reported");
  assert.equal(message.coordinationEvent.reportId,item.id);
  assert.equal(message.coordinationEvent.planId,plan.planId);
  assert.match(message.text,/Release website\nRelease complete. Login unverified/);
  assert.doesNotMatch(message.text,/Wrong turn/);
  assert.ok(Array.from(message.text).length<1300);
  assert.ok(!Object.hasOwn(message,"resultSource"));
  const receipt=f.store.selectOne("SELECT * FROM session_mailbox_messages WHERE message_id=?",[(await f.coordinator.get(id)).report_message_id]);
  assert.equal(receipt.intent,"acknowledgement");
  assert.equal(receipt.operation_id,null);
  const group=f.store.getSessionItem(f.source.sessionId,"coordination-progress:"+plan.planId).coordinationProgress;
  assert.equal(group.items[0].reportMessageId,"release-final");
  assert.equal(group.items[0].title,"Release website");
  assert.equal(group.counts.accepted,0);
  assert.equal(group.counts.delivered,0);
  assert.notEqual(checklists.read(f.parent.id,{planId:plan.planId}).steps[1].status,"completed");
  const page=await f.coordinator.progress.report(owner,plan.planId,group.items[0].assignmentId);
  assert.equal(page.nextOffset,1600);
  assert.equal(page.text,(await f.coordinator.progress.report(owner,accepted.batchId,item.id)).text);
  const otherOwner=f.store.getLogicalSessionByLegacySessionId(work.sessionId).logicalSessionId;
  await assert.rejects(f.coordinator.progress.report(otherOwner,accepted.batchId,item.id),{code:"COORDINATION_PROGRESS_NOT_FOUND"});
  await assert.rejects(f.coordinator.progress.report(owner,plan.planId,"unknown"),{code:"COORDINATION_PROGRESS_NOT_FOUND"});
  // Reusing a child must not redirect an earlier report to the newest assignment.
  f.store.db.run("UPDATE coordination_progress_assignments SET report_message_id='other-turn' WHERE dispatch_id=?",[id]);
  const end=await f.coordinator.progress.report(owner,accepted.batchId,item.id,page.nextOffset);
  assert.equal(page.text+end.text,result);
  assert.equal(end.nextOffset,null);
});

test("parent feedback survives a missing summary session, live dialogue, reconnect and later receipt recovery",async t=>{
  const f=await recoveryFixture(t);
  const parent=f.source.sessionId;
  const accepted=await f.coordinator.acceptDispatch(f.source,{items:[f.item("late-summary")]});
  const id=accepted.dispatches[0].dispatchId;
  await f.coordinator.runDispatch(id);
  const dispatch=await f.coordinator.get(id);
  const work=f.store.updateAgentTask(dispatch.operation_id,{status:"running",targetTurnId:"turn:deployed"});
  historyItem(f,work.sessionId,"deployed","Published. Verification pending.");
  await f.remove();
  f.store.upsertSessionTurn({sessionId:parent,bindingId:f.source.providerBindingId,routingVersion:1,
    turnId:"concurrent-dialogue",executionStatus:"running"});
  const before=readSessionSync(f.store,parent,null);
  const cursor=f.store.lastAgentMessageSequence(parent);
  await f.coordinator.onRuntimeEvent("AgentWorkCompleted",{task:f.store.updateAgentTask(work.operationId,{status:"completed"})});
  await f.coordinator.flushReports();
  assert.equal((await f.coordinator.get(id)).report_message_id,null);
  const delta=readSessionSync(f.store,parent,before.revision);
  const reports=delta.changes.flatMap(change=>change.ops).filter(op=>op.item?.coordinationEvent?.kind==="child_result");
  assert.equal(reports.length,1);
  assert.equal(reports[0].op,"message.upsert");
  assert.equal(reports[0].item.coordinationEvent.reportId,reports[0].messageId);
  const sequence=f.store.lastAgentMessageSequence(parent);
  assert.ok(sequence>cursor);
  const snapshot=readSessionSync(f.store,parent,null).page;
  assert.equal(snapshot.execution.activeTurnId,"concurrent-dialogue");
  assert.equal(snapshot.items.find(item=>item.id===reports[0].messageId)?.coordinationEvent.reportId,reports[0].messageId);
  await f.shadow.requestRecovery("session:parent");
  await f.coordinator.flushReports();
  assert.ok((await f.coordinator.get(id)).report_message_id);
  assert.equal(f.store.lastAgentMessageSequence(parent),sequence);
  assert.equal(f.store.getItems(parent).filter(item=>item.id.startsWith("child-result:")).length,1);
});

test("failed child dispatch informs the parent without claiming acceptance or offering an unrelated report",async t=>{
  const f=await recoveryFixture(t);
  const accepted=await f.coordinator.acceptDispatch(f.source,{items:[f.item("blocked-child")]});
  const id=accepted.dispatches[0].dispatchId;
  await f.coordinator.runDispatch(id);
  await f.coordinator.update(id,{status:"failed",error_message:"Login unavailable"});
  await f.coordinator.flushReports();
  await f.coordinator.flushReports();
  const notices=f.store.getItems(f.source.sessionId).filter(i=>i.id.startsWith("child-result:")).map(publicClientMessage);
  assert.equal(notices.length,1);
  assert.equal(notices[0].coordinationEvent.phase,"failed");
  assert.equal(notices[0].coordinationEvent.reportId,undefined);
  assert.match(notices[0].text,/Login unavailable/);
});

test('progress report reading is bounded and cannot read an unrelated child message',async t=>{
 const f=await fixture(t),accepted=(await f.coordinator.acceptDispatch(f.source,{items:[f.item('report-read')]},{sourceTurnId:'report-reader'}));
 const id=accepted.dispatches[0].dispatchId;await f.coordinator.runDispatch(id);
 const child=f.store.getWorkerSession((await f.coordinator.get(id)).target_worker_session_id);
 historyItem(f,child.legacy_session_id,'progress-report','😀'.repeat(2000));
 (await f.coordinator.progress.correlateReports(id,'progress-report'));
 const snapshot=(await f.coordinator.progress.refresh(accepted.batchId)),assignment=snapshot.items[0].assignmentId;
 const report=(await f.coordinator.progress.report('session:parent',accepted.batchId,assignment));
 assert.equal(report.nextOffset,1600);assert.equal(Array.from(report.text).length,1600);
 const other=f.child('Foreign_report'),meta=f.open('foreign-report',other.id);
 historyItem(f,meta.sessionId,'foreign-report-message','private');
 (await f.coordinator.progress.correlateReports(id,'foreign-report-message'));
 (await assert.rejects(async ()=>(await f.coordinator.progress.report('session:parent',accepted.batchId,assignment)),{code:'COORDINATION_PROGRESS_NOT_FOUND'}));
});

test('progress survives a service restart and manual children use the same projection',async t=>{
 const f=await fixture(t);
 f.store.db.run("UPDATE logical_sessions SET legacy_session_id=? WHERE session_kind='worker' AND logical_session_id=?",[f.source.sessionId,f.parent.id]);
 const child=f.child('Manual_progress');f.open('manual-progress',child.id);
 (await f.coordinator.progress.adoptManualWorkerSession(child.id));
 const batch=f.store.selectOne('SELECT batch_id FROM coordination_progress_assignments WHERE worker_session_id=?',[child.id]);
 assert.ok(batch);
 const first=(await f.coordinator.progress.refresh(batch.batch_id));
 const restored=new (f.coordinator.progress.constructor)({store:projectWorkspaceTestStore(f.store)});
 assert.deepEqual((await restored.latest(f.parent.id)),first);
 assert.equal((await restored.page('session:parent',batch.batch_id)).items[0].workerSessionId,child.id);
 assert.equal((await restored.reportBatch({type:'mailbox_event',coordinationPurpose:'parent_report'},'session:parent')),null);
});

test('paired progress pages allow their bounded query, require credentials and reject another Session',async t=>{
 const f=await fixture(t),accepted=(await f.coordinator.acceptDispatch(f.source,{items:[f.item('mobile-progress')]},{sourceTurnId:'mobile-progress'}));
 await f.coordinator.runDispatch(accepted.dispatches[0].dispatchId);(await f.coordinator.progress.refresh(accepted.batchId));
 const authority=new ClientDeviceAuthority(join(f.store.dataRoot,'test-progress-devices'));await authority.initialize();
 const invite=authority.invite(),claim=authority.claim({...invite,name:'Test iPhone'});await authority.approve(invite.pairingId,true);
 const credentials=await authority.exchange(claim);
 const resolveSession=id=>{const route=f.store.getLogicalSession(id)??f.store.getLogicalSessionByLegacySessionId(id);return{sessionId:route?.legacySessionId??id,logicalSessionId:route?.logicalSessionId??id};};
 const gateway=new ClientDeviceGateway(authority,{detailActionService:{},sessionAPI:{inspector:new ClientInspectorAPI({store:projectWorkspaceTestStore(f.store),databaseStore:projectWorkspaceTestStore(f.store),resolveSession})}});
 const server=createServer((request,response)=>gateway.handle(request,response));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
 const root=`http://127.0.0.1:${server.address().port}/client/v1/sessions/`;
 const headers={authorization:`Bearer ${credentials.accessToken}`};
 const path=`session:parent/coordination-progress/${accepted.batchId}?offset=0`;
 const page=await fetch(root+path,{headers});assert.equal(page.status,200,await page.clone().text());assert.equal((await page.json()).items.length,1);
 assert.equal((await fetch(root+path)).status,401);
 const child=f.store.getWorkerSession((await f.coordinator.get(accepted.dispatches[0].dispatchId)).target_worker_session_id);
 assert.equal((await fetch(root+`${child.legacy_session_id}/coordination-progress/${accepted.batchId}?offset=0`,{headers})).status,404);
 assert.equal((await fetch(root+path+'&arbitrary=1',{headers})).status,403);
});

test('late completion reports cannot overwrite the latest instruction summary for that child',async t=>{
 const f=await fixture(t),one=(await f.coordinator.acceptDispatch(f.source,{items:[f.item('late-progress')]},{sourceTurnId:'late-one'}));
 await f.coordinator.runDispatch(one.dispatches[0].dispatchId);
 const workerSessionId=(await f.coordinator.get(one.dispatches[0].dispatchId)).target_worker_session_id;
 const two=(await f.coordinator.acceptDispatch(f.source,{items:[{action:'send',workerSessionId,text:'后续工作',idempotencyKey:'late-two'}]},
  {sourceTurnId:'late-two',batchId:one.batchId}));
 await f.coordinator.runDispatch(two.dispatches[0].dispatchId);
 (await f.coordinator.progress.annotate(one.batchId,{updates:[{workerSessionId,summary:'正在处理后续工作'}]}));
 const snapshot=(await f.coordinator.progress.annotate(one.batchId,{updates:[{workerSessionId,summary:'旧工作已结束'}],reportDispatchIds:[one.dispatches[0].dispatchId]}));
 assert.equal(snapshot.items[0].summary,'正在处理后续工作');
});

test("large dispatches use one existing progress batch and admit each item without waiting for startup",async t=>{
  const f=await fixture(t);
  const receipt=(await f.coordinator.acceptDispatch(f.source,{items:Array.from({length:23},(_,i)=>f.item(`chunk-${i}`))}));
  assert.equal(receipt.accepted,true);assert.equal(receipt.dispatches.length,23);
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM coordination_progress_batches").count,1);
  for(const row of receipt.dispatches) await f.coordinator.runDispatch(row.dispatchId);
  assert.equal(f.starts.length,23);
});

for (const provider of ['codex-app-server','claude-sdk']) test(`saved continuation resumes reads and dispatches only once (${provider})`,async t=>{
 let clock=0;
 const f=await restrictedFixture(t,provider,true,{now:()=>clock});
 f.run(async input=>{
   if(!JSON.parse(input.prompt).readResults.length) return {text:JSON.stringify({kind:'read',reply:'',items:[],queries:[readQuery('list_children')]})};
   clock+=300000;throw Object.assign(new Error('planner deadline'),{code:'BACKGROUND_TIMEOUT'});
 });
 const receipt=await f.application.sendMessage(f.source.sessionId,'原始开发要求',{idempotencyKey:'resumable'});
 const operation=f.store.getAgentTask(receipt.continuation.operationId);
 assert.equal((await f.mailbox.dispatchDecision(operation)).allowed,true);
 const old=f.turns;
 const restored=new CoordinationTurnService({store:projectWorkspaceTestStore(f.store),registry:old.registry,dispatch:f.coordinator,resolveReference:f.reference,now:()=>clock,
  planner:{run:async input=>{
    const payload=JSON.parse(input.prompt);assert.equal(payload.message,'原始开发要求');assert.equal(payload.readResults.length,1);
    return {text:JSON.stringify(f.instruction())};
  }}});
 f.application.coordinationTurns=restored;
 const registered=[];(await restored.recover((sessionId,id)=>registered.push(id)));assert.deepEqual(registered,[operation.operationId]);
 const context={idempotencyKey:operation.operationId,source:operation.source,options:{agentTask:operation}};
 const result=await f.application.sendMessage(f.source.sessionId,operation.text,context);
 await f.application.sendMessage(f.source.sessionId,operation.text,context);
 assert.equal(result.executionMode,'coordination');
 assert.equal((await f.coordinator.listForParent(f.parent.id)).length,1);
 const row=(await f.coordinator.listForParent(f.parent.id))[0];
 assert.equal(JSON.parse((await f.coordinator.get(row.dispatchId)).request_json).idempotencyKey,'coordination:resumable:0');
});

test('continuation persists unfinished read calls and executes them before replanning',async t=>{
 let clock=0;
 const f=await restrictedFixture(t,'codex-app-server',true,{now:()=>clock});
 f.run(async()=>({text:JSON.stringify({kind:'read',reply:'',items:[],queries:[readQuery('read_task'),readQuery('list_children')]})}));
 const execute=f.turns.readOnly.execute.bind(f.turns.readOnly);
 f.turns.readOnly.execute=(...args)=>{const value=execute(...args);clock=300000;return value;};
 const receipt=await f.application.sendMessage(f.source.sessionId,'分页汇总',{idempotencyKey:'unfinished-reads'});
 const operation=f.store.getAgentTask(receipt.continuation.operationId);
 assert.equal(operation.source.coordinationContinuation.pendingQueries[0].tool,'list_children');
 f.turns.readOnly.execute=execute;
 f.run(async input=>{assert.equal(JSON.parse(input.prompt).readResults.length,2);return {text:JSON.stringify({kind:'discussion',reply:'汇总完毕',items:[]})};});
 const result=await f.application.sendMessage(f.source.sessionId,operation.text,{idempotencyKey:operation.operationId,options:{agentTask:operation}});
 assert.equal(f.store.getSessionItem(f.source.sessionId,`${result.turnId}:result`).text,'汇总完毕');
});

test('mode changes retire queued continuations and cannot fall through to native execution',async t=>{
 let clock=0;const f=await restrictedFixture(t,'codex-app-server',true,{now:()=>clock});
 f.run(async input=>{if(!JSON.parse(input.prompt).readResults.length)return {text:JSON.stringify({kind:'read',reply:'',items:[],queries:[readQuery('read_task')]})};
 clock=300000;throw Object.assign(new Error('timeout'),{code:'BACKGROUND_TIMEOUT'});});
 const receipt=await f.application.sendMessage(f.source.sessionId,'查询',{idempotencyKey:'toggle-continuation'});
 const operation=f.store.getAgentTask(receipt.continuation.operationId);
 (await f.projectService.updateWorkerSession(f.parent.id,{coordinationEnabled:false}));
 assert.equal(f.store.getAgentTask(operation.operationId).status,'cancelled');
 await assert.rejects(f.application.sendMessage(f.source.sessionId,operation.text,{idempotencyKey:operation.operationId,options:{agentTask:operation}}),{code:'COORDINATION_CONTINUATION_RETIRED'});
 assert.equal((await f.coordinator.listForParent(f.parent.id)).length,0);
});

test('repeated unchanged reads do not generate an endless chain of continuation jobs',async t=>{
 let clock=0;const f=await restrictedFixture(t,'codex-app-server',true,{now:()=>clock});
 f.run(async input=>{if(!JSON.parse(input.prompt).readResults.length)return {text:JSON.stringify({kind:'read',reply:'',items:[],queries:[readQuery('read_task')]})};
 clock+=300000;throw Object.assign(new Error('timeout'),{code:'BACKGROUND_TIMEOUT'});});
 const receipt=await f.application.sendMessage(f.source.sessionId,'查询',{idempotencyKey:'no-loop'});
 const operation=f.store.getAgentTask(receipt.continuation.operationId);
 let calls=0, finalReads;f.run(async input=>{if(++calls===1)return {text:JSON.stringify({kind:'read',reply:'',items:[],queries:[readQuery('read_task')]})};
 finalReads=JSON.parse(input.prompt).readResults;
 clock+=300000;throw Object.assign(new Error('timeout'),{code:'BACKGROUND_TIMEOUT'});});
 const result=await f.application.sendMessage(f.source.sessionId,operation.text,{idempotencyKey:operation.operationId,options:{agentTask:operation}});
 assert.equal(finalReads?.length,1,JSON.stringify(finalReads));
 assert.equal(result.continuation,undefined);assert.equal(f.terminals.at(-1).status,'failed');
 assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM agent_operations WHERE json_extract(source_json,'$.coordinationContinuation.version')=1").n,1);
});

async function shadowReviewTimeoutFixture(t, provider = "codex-app-server") {
  const f = await recoveryFixture(t, provider, true);
  const id = await f.finish("review_timeout",{closeoutMode:"model_review",reviewCriteria:"检查原派发的固定成果"});
  (await f.coordinator.flushReports());
  const dispatch = (await f.coordinator.get(id));
  const logical = f.store.getLogicalSession(f.original.shadow_session_id);
  const reference = { sessionId:logical.legacySessionId, logicalSessionId:logical.logicalSessionId,
    bindingId:logical.activeBinding.bindingId, routingVersion:logical.routingVersion, providerId:provider };
  const mail = (await f.mailbox.raw(reference.logicalSessionId, dispatch.report_message_id));
  const root = f.store.getAgentTask(mail.operation_id);
  (await f.projectService.updateWorkerSession(f.parent.id, {coordinationEnabled:false}));
  let now = 0, plan;
  const delivered = [];
  f.shadow.deliverChild = async childId => { delivered.push(childId); return {operationId:"delivery:reviewed"}; };
  const turns = new CoordinationTurnService({ store:projectWorkspaceTestStore(f.store), dispatch:f.coordinator, resolveReference:() => reference,
    now:() => now, registry:{supports:() => true, get:() => ({descriptor:{metadata:{backgroundExecutionPolicies:["no-tools"]}}})},
    planner:{run:async input => { input.onStart(); return plan(input); }},
    onTerminal:async ({turnId,status}) => {
      const op = f.store.getAgentTaskForTurn(reference.sessionId, turnId);
      if (op) (await f.coordinator.onRuntimeEvent(status === "failed" ? "AgentWorkFailed" : "AgentWorkCompleted",
        {task:f.store.updateAgentTask(op.operationId, {status})}));
    } });
  const start = async (op, planner) => {
    plan = planner;
    const project = f.store.updateAgentTask(op.operationId, {status:"running"});
    const result=await turns.send(reference, project.text, {idempotencyKey:project.source.mailboxMessageId,source:project.source,options:{agentTask:project}});
    await f.drainEvents();await f.drainEffects();return result;
  };
  const timeout = () => { throw Object.assign(new Error("planner timed out"), {code:"BACKGROUND_TIMEOUT"}); };
  return {...f, turns, reference, root, dispatch, start, timeout, delivered, advance:ms => {now += ms;}};
}

test("a summary and its main share a delivery receipt while only the live executor can deliver", async t => {
  const f = await shadowReviewTimeoutFixture(t);
  const { reference, dispatch, parent } = f;
  const workerSessionId = dispatch.target_worker_session_id;
  const metadata = { sessionId: reference.sessionId, logicalSessionId: reference.logicalSessionId,
    providerBindingId: reference.bindingId };
  const input = { workerSessionId, requestKey: "reviewed-delivery" };
  const review = { workerSessionId, dispatchId: dispatch.dispatch_id, operationId: dispatch.operation_id,
    turnId: f.store.getAgentTask(dispatch.operation_id).targetTurnId, finalMessageId: "final:review_timeout",
    reportGeneration: dispatch.report_generation, reviewCriteria: JSON.parse(dispatch.request_json).reviewCriteria,
    messageId: dispatch.report_message_id };
  assert.notEqual(reference.logicalSessionId, parent.id);
  assert.notEqual(reference.sessionId, f.source.sessionId);
  assert.equal(f.store.getWorkerSession(parent.id).legacy_session_id, f.source.sessionId);
  assert.equal(f.store.getSession(reference.sessionId).workerSessionId, parent.id);

  const deliver = () => f.coordinator.deliverChild(metadata, input, review);
  const { operationId } = await deliver();
  assert.equal((await deliver()).operationId, operationId);
  assert.equal((await f.coordinator.deliverChild(f.source, input)).operationId, operationId);
  const port = projectWorkspaceTestStore(f.store);
  const saved = await port.query("childDeliveryGetOperation", [operationId]);
  assert.deepEqual(saved.actor, { type: "parent_session", id: reference.logicalSessionId });
  assert.equal(saved.parentWorkerSessionId, parent.id);
  await port.command("childDeliveryClaimOperation", [saved]);
  const authorize = () => port.query("childDeliveryAssertAuthority", [operationId]);
  assert.equal((await authorize()).operationId, operationId);

  f.store.db.run(`UPDATE coordination_shadow_sessions SET scope_json='["dispatch_children"]'
    WHERE main_session_id=? AND shadow_session_id=?`, [parent.id, reference.logicalSessionId]);
  await assert.rejects(deliver(), { code: "SHADOW_DELEGATION_INVALID" });
  await assert.rejects(authorize(), { code: "SHADOW_REVIEW_CHANGED" });
  f.store.db.run("UPDATE coordination_shadow_sessions SET state='failed' WHERE shadow_session_id=?", [reference.logicalSessionId]);
  await assert.rejects(f.shadow.assertDelegate(reference.logicalSessionId, "deliver_children"), { code: "SHADOW_DELEGATION_UNAVAILABLE" });
  await assert.rejects(authorize(), { code: "SHADOW_REVIEW_CHANGED" });
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM child_session_delivery_operations WHERE child_worker_session_id=?", [workerSessionId]).n, 1);
  assert.equal(f.store.getWorkerSession(parent.id).legacy_session_id, f.source.sessionId);
});

test("routine results and host closeout proceed while a separate model review is in progress", async t=>{
  const f=await shadowReviewTimeoutFixture(t);
  const {dispatches}=await f.coordinator.acceptDispatch(f.source,{items:[
    f.item("retained"),{...f.item("automatic"),closeoutMode:"host_on_result"}
  ]});
  for(const {dispatchId} of dispatches) await f.coordinator.runDispatch(dispatchId);
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  const review=f.start(f.root,async ()=>{
    entered.resolve();
    await release.promise;
    return {text:JSON.stringify({kind:"discussion",reply:"已核对",items:[],progressUpdates:[
      {workerSessionId:f.dispatch.target_worker_session_id,summary:"已核对",outcome:"ready"}]})};
  });
  try {
    await Promise.race([entered.promise,review.then(()=>assert.fail("expected a model review"))]);
    for(const {dispatchId} of dispatches) {
      const {operation_id}=await f.coordinator.get(dispatchId);
      const work=f.store.updateAgentTask(operation_id,{status:"completed",targetTurnId:`turn:${dispatchId}`});
      historyItem(f,work.sessionId,dispatchId,"Done");
      await f.coordinator.onRuntimeEvent("AgentWorkCompleted",{task:work});
    }
    await f.coordinator.flushReports();
    const [retained,automatic]=await Promise.all(dispatches.map(d=>f.coordinator.get(d.dispatchId)));
    const mail=await f.mailbox.raw(f.original.shadow_session_id,retained.report_message_id);
    assert.equal(mail.intent,"acknowledgement");
    assert.equal(mail.operation_id,null);
    assert.equal(automatic.report_message_id,null);
    assert.ok(f.store.selectOne("SELECT operation_id FROM child_reclamation_receipts WHERE dispatch_id=?",
      [automatic.dispatch_id])?.operation_id);
    assert.deepEqual(f.delivered,[]);
  } finally {
    release.resolve();
    await review;
  }
  assert.deepEqual(f.delivered,[f.dispatch.target_worker_session_id]);
});

test("a requirement revision alone cannot retire a still-current result under review",async t=>{
  const f=await shadowReviewTimeoutFixture(t);
  await f.start(f.root,async input=>{
    assert.match(input.developerInstructions,/Review only the exact results in reviewableResults/);
    assert.match(input.developerInstructions,/For all other progressUpdates use outcome=null/);
    assert.doesNotMatch(input.developerInstructions,/For every inspected child/);
    const [target]=JSON.parse(input.prompt).reviewableResults;
    assert.equal(target.dispatchId,f.dispatch.dispatch_id);
    assert.equal(target.finalMessageId,"final:review_timeout");
    await f.shadow.revise("session:parent");
    return {text:JSON.stringify({kind:"discussion",reply:"已核对",items:[],progressUpdates:[
      {workerSessionId:f.dispatch.target_worker_session_id,summary:"已核对",outcome:"ready"}]})};
  });
  await nextTick();
  assert.deepEqual(f.delivered,[f.dispatch.target_worker_session_id]);
});

test("a withdrawn result cannot be approved using another Session's identically named item",async t=>{
  const f=await shadowReviewTimeoutFixture(t);
  const op=f.store.getAgentTask(f.dispatch.operation_id);
  await f.start(f.root,input=>{
    const [reviewed]=JSON.parse(input.prompt).reviewableResults;
    assert.equal(reviewed.finalMessageId,"final:review_timeout");
    f.store.db.run("UPDATE session_items SET status='cancelled' WHERE session_id=? AND id=?",[op.sessionId,reviewed.finalMessageId]);
    f.store.upsertTimelineItemProjection(f.source.sessionId,{id:reviewed.finalMessageId,turnId:"elsewhere",
      type:"agentMessage",text:"Other Session",status:"completed",createdAt:new Date(Date.now()+1000).toISOString()});
    return {text:JSON.stringify({kind:"discussion",reply:"已检查",items:[],progressUpdates:[
      {workerSessionId:f.dispatch.target_worker_session_id,summary:"已检查",outcome:"ready"}]})};
  });
  assert.deepEqual(f.delivered,[]);
  assert.equal(f.store.selectOne("SELECT count(*) n FROM coordination_shadow_reclamation WHERE worker_session_id=?",[f.dispatch.target_worker_session_id]).n,0);
});

test("a final message changed during review cannot be substituted for the reviewed evidence",async t=>{
  const f=await shadowReviewTimeoutFixture(t);
  const op=f.store.getAgentTask(f.dispatch.operation_id);
  let reviewed;
  await f.start(f.root,input=>{
    reviewed=JSON.parse(input.prompt).reviewableResults;
    f.store.upsertTimelineItemProjection(op.sessionId,{id:"final:changed",turnId:op.targetTurnId,
      type:"agentMessage",text:"A different result",status:"completed",createdAt:new Date(Date.now()+1000).toISOString()});
    return {text:JSON.stringify({kind:"discussion",reply:"已核对",items:[],progressUpdates:[
      {workerSessionId:f.dispatch.target_worker_session_id,summary:"已核对",outcome:"ready"}]})};
  });
  assert.equal(reviewed[0].finalMessageId,"final:review_timeout");
  assert.deepEqual(f.delivered,[]);
  assert.equal(f.store.selectOne("SELECT count(*) n FROM coordination_shadow_reclamation WHERE worker_session_id=?",[f.dispatch.target_worker_session_id]).n,0);
});

async function blockedMergeFixture(t, provider) {
  const f = await shadowReviewTimeoutFixture(t, provider);
  const workerSessionId = f.dispatch.target_worker_session_id, shadowId = f.reference.logicalSessionId;
  const report = (await f.shadow.publish({ shadowId, turnId:"merge-review", revision:0, body:"已验收，准备合入父工作树" }));
  (await f.shadow.recordDelivery({ shadowId, workerSessionId, reportId:report.report_id, evidence:(await f.shadow.deliveryEvidence(workerSessionId)) }));
  const git = {repositoryId:"repo:shared", parentWorktreeId:"tree:parent", worktreeId:"tree:child", headOid:"accepted"};
  const operation = {operationId:"delivery:merge", workerSessionId, actor:{type:"shadow_session",id:shadowId}, phase:"code",
    errorCode:"CHILD_DELIVERY_GIT_PAUSED", errorMessage:"合并作业暂停", progress:{gitJobId:"job:merge"}};
  const now = new Date().toISOString();
  f.store.createWorkspace({workspaceId:"workspace:shared",kind:"linkedLocal",ownership:"userManaged",rootPath:"/repo"});
  f.store.db.run("INSERT INTO git_repositories(repository_id,workspace_id,common_git_dir,discovered_at,last_validated_at) VALUES (?,?,?,?,?)",
    [git.repositoryId,"workspace:shared","/repo/.git",now,now]);
  f.store.db.run(`INSERT INTO child_session_delivery_operations
    (operation_id,child_worker_session_id,parent_worker_session_id,project_id,approval_operation_id,snapshot_json,actor_json,state,phase,error_code,error_message,progress_json,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,'blocked','code',?,?,?,?,?)`, [operation.operationId,workerSessionId,f.parent.id,f.project.id,report.report_id+":"+workerSessionId,
    JSON.stringify({git}),JSON.stringify(operation.actor),operation.errorCode,operation.errorMessage,JSON.stringify(operation.progress),now,now]);
  const job = f.store.createWorktreeIntegrationJob({id:operation.progress.gitJobId,repositoryId:git.repositoryId,status:"paused",
    phase:"conflict",planFingerprint:"fixed",details:{currentWorktreeId:git.worktreeId,dispatchSafety:{blockedWorktreeIds:[git.parentWorktreeId]},
      plan:{mainWorktreeId:git.parentWorktreeId,targetWorktreeId:git.parentWorktreeId,sourceWorktreeIds:[git.worktreeId],
        reservedWorktreeIds:[git.parentWorktreeId,git.worktreeId],
        items:[{worktreeId:git.worktreeId,commitHead:git.headOid,mergeStatus:"conflict",conflictFiles:["packages/data/api.ts"]}]}}});
  return {...f,job,git,operation};
}

async function conflictRepairFixture(t) {
  const f = await blockedMergeFixture(t);
  const resolver = f.store.createWorkerSession({
    projectId:f.project.id, mainAgentId:f.role.agentId, title:"Resolve_conflict"
  }, {}, {processingSource:"child_reclamation", processingJobId:f.job.id});
  const {sessionId} = f.open("resolver",resolver.id);
  const port = projectWorkspaceTestStore(f.store);
  const read = () => port.query("childDeliveryGetOperation",[f.operation.operationId]);
  const notice = {id:"notice:one", jobId:f.job.id, sessionId, stepId:"step:verify", body:"Missing migration"};
  const resolution = {workerSessionId:resolver.id, sessionId, status:"running",
    worktreeId:f.git.worktreeId, decisionNotice:notice};
  const update = (phase, value = resolution) => f.store.updateWorktreeIntegrationJob(f.job.id,
    {phase,details:{...f.job.details,conflictResolution:value}});
  const park = async (job, errorCode="CHILD_DELIVERY_CONFLICT_BLOCKED") =>
    port.command("childDeliveryPark",[await read(),{errorCode, errorMessage:notice.body},
      {condition:"job_change",jobId:job.id,status:job.status,phase:job.phase,updatedAt:job.updatedAt}]);
  const effects = () => f.store.selectAll(`SELECT payload_json FROM coordination_effect_queue
    WHERE event_type='child.shadow_blocked' AND json_extract(payload_json,'$.input.operationId')=?`,[f.operation.operationId]);
  return {...f, resolver, port, read, resolution, notice, update, park, effects};
}

test("a technical conflict wakes its summary once while the original delivery stays subscribed", async t => {
  const f = await conflictRepairFixture(t);
  const waiting = await f.park(f.update("conflict_resolution_blocked"));
  assert.equal(waiting.state,"waiting");
  assert.equal(f.effects().length,1);
  assert.equal(JSON.parse(f.effects()[0].payload_json).input.updatedAt,waiting.updatedAt);
  const subscription = () => f.store.selectOne("SELECT effect_id,subject FROM coordination_waits WHERE owner=? AND condition='job_change'",[waiting.operationId]);
  const parked = subscription();
  const runnable = async () => (await f.port.readPendingCoordinationEffects({kinds:["child.delivery"]}))
    .filter(effect => effect.input.operationId === waiting.operationId);
  assert.equal(parked.subject,f.job.id);
  assert.deepEqual(await runnable(),[]);
  await f.port.command("childDeliveryRecover",[{stage:"operations"}]);
  assert.equal(f.effects().length,1);
  const message = await f.shadow.deliveryBlocked(waiting,f.mailbox);
  assert.equal((await f.shadow.deliveryBlocked(waiting,f.mailbox)).messageId,message.messageId);
  const shadowId = f.reference.logicalSessionId;
  const row = await f.mailbox.raw(shadowId,message.messageId);
  const queueItem = f.store.getAgentTask(row.operation_id);
  assert.equal(queueItem.sessionId,f.reference.sessionId);
  assert.equal(queueItem.operationId,row.operation_id);
  assert.equal(queueItem.source.mailboxMessageId,message.messageId);
  assert.notEqual(row.operation_id,waiting.operationId);
  assert.equal(JSON.parse(row.authorization_json).shadowDeliveryId,waiting.operationId);
  assert.equal(await f.coordinator.pendingShadowReview(f.parent.id,message.messageId),false);
  assert.equal(await f.coordinator.pendingShadowReview(f.resolver.id,message.messageId),false);
  assert.equal(row.intent,"response_required");
  assert.ok(row.body.includes(f.resolver.id));
  assert.ok(row.body.includes(f.notice.stepId));
  assert.equal(await f.coordinator.pendingShadowReview(shadowId,message.messageId),true);
  assert.deepEqual(subscription(),parked);
  f.update("conflict_resolution_running",{...f.resolution,decisionNotice:null});
  assert.equal(await f.coordinator.pendingShadowReview(shadowId,message.messageId),false);
  assert.equal(await f.shadow.deliveryBlocked(waiting,f.mailbox),null);
  assert.ok(!subscription());
  await f.port.command("childDeliveryRecover",[{stage:"operations"}]);
  const resumed = await f.read();
  assert.equal(resumed.operationId,waiting.operationId);
  assert.equal(resumed.progress.gitJobId,f.job.id);
  assert.deepEqual((await runnable()).map(effect => effect.effectId),[parked.effect_id]);
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM worktree_integration_jobs WHERE repository_id=?",[f.git.repositoryId]).n,1);
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_mailbox_messages WHERE source_id=?",[waiting.operationId]).n,1);
});

test("conflict review rejects obsolete notices, mismatched sessions, and paused verification", async t => {
  const f = await conflictRepairFixture(t);
  const phase = "conflict_resolution_blocked";
  const waiting = await f.park(f.update(phase));
  const notify = () => f.shadow.deliveryBlocked(waiting,f.mailbox);
  const first = await notify();
  const pending = () => f.coordinator.pendingShadowReview(f.reference.logicalSessionId,first.messageId);
  for (const patch of [{workerSessionId:f.parent.id}, {sessionId:f.source.sessionId},
    {decisionNotice:{...f.notice,jobId:"job:unrelated"}}, {decisionNotice:{...f.notice,sessionId:f.source.sessionId}},
    {worktreeId:f.git.parentWorktreeId}]) {
    f.update(phase,{...f.resolution,...patch});
    assert.equal(await notify(),null);
    assert.equal(await pending(),false);
  }
  const otherHead = {...f.job.details.plan,items:[{...f.job.details.plan.items[0],commitHead:"replaced"}]};
  f.store.updateWorktreeIntegrationJob(f.job.id,{phase,details:{...f.job.details,plan:otherHead,conflictResolution:f.resolution}});
  assert.equal(await notify(),null);
  f.update(phase,{...f.resolution,decisionNotice:{...f.notice,id:"notice:two",body:"Different dependency"}});
  assert.equal(await f.coordinator.pendingShadowReview(f.reference.logicalSessionId,first.messageId),false);
  f.store.db.run(`INSERT INTO verification_budgets
    (instruction_id,worker_session_id,session_id,limit_count,enabled,pause_reason,created_at)
    VALUES(?,?,?,1,1,'budget',?)`,[f.resolver.id,f.resolver.id,f.resolver.id,new Date().toISOString()]);
  assert.equal(await notify(),null);
  f.store.db.run("UPDATE verification_budgets SET pause_reason='user' WHERE instruction_id=?",[f.resolver.id]);
  assert.equal(await notify(),null);
  f.store.db.run("UPDATE verification_budgets SET pause_reason=NULL WHERE instruction_id=?",[f.resolver.id]);
  const second = await notify();
  assert.notEqual(second.messageId,first.messageId);
  assert.equal((await notify()).messageId,second.messageId);
  assert.equal(await pending(),false);
  assert.equal(await f.coordinator.pendingShadowReview(f.reference.logicalSessionId,second.messageId),true);
  f.store.db.run(`UPDATE agent_operations SET execution_evidence_json=json_set(COALESCE(execution_evidence_json,'{}'),
    '$.manualChildStop',json_object('actor','user','occurredAt',?)) WHERE operation_id=?`,
    [new Date().toISOString(),f.dispatch.operation_id]);
  assert.equal(await f.coordinator.pendingShadowReview(f.reference.logicalSessionId,second.messageId),false);
  assert.equal(await notify(),null);
});

test("a live conflict review requires the same summary grant and unpaused parent and child", async t => {
  const f = await conflictRepairFixture(t);
  const waiting = await f.park(f.update("conflict_resolution_blocked"));
  const notify = () => f.shadow.deliveryBlocked(waiting,f.mailbox);
  const shadowId = f.reference.logicalSessionId;
  const note = await notify();
  const pending = () => f.coordinator.pendingShadowReview(shadowId,note.messageId);
  const scope = f.store.selectOne("SELECT scope_json FROM coordination_shadow_sessions WHERE shadow_session_id=?",[shadowId]);
  const setScope = value => f.store.db.run("UPDATE coordination_shadow_sessions SET scope_json=? WHERE shadow_session_id=?",[value,shadowId]);
  setScope("[]");
  assert.equal(await pending(),false);
  setScope(scope.scope_json);
  assert.equal(await pending(),true);
  for (const id of [f.parent.id,waiting.workerSessionId]) {
    f.store.db.run(`INSERT INTO verification_budgets
      (instruction_id,worker_session_id,session_id,limit_count,enabled,pause_reason,created_at)
      VALUES(?,?,?,1,1,'budget',?)`, [id,id,id,new Date().toISOString()]);
    assert.equal(await pending(),false);
    assert.equal(await notify(),null);
    f.store.db.run("UPDATE verification_budgets SET enabled=0,pause_reason='user' WHERE instruction_id=?",[id]);
    assert.equal(await pending(),false);
    assert.equal(await notify(),null);
    f.store.db.run("UPDATE verification_budgets SET pause_reason=NULL WHERE instruction_id=?",[id]);
    assert.equal((await notify()).messageId,note.messageId);
    assert.equal(await pending(),true);
  }
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_mailbox_messages WHERE source_id=?",[waiting.operationId]).n,1);
  assert.equal((await f.read()).progress.gitJobId,f.job.id);
});

test("ordinary merge waits and pending user decisions do not request technical repair", async t => {
  const f = await conflictRepairFixture(t);
  for (const [phase,code] of [["conflict_resolution_running","CHILD_DELIVERY_RESOLVING_CONFLICT"],
    ["conflict_waiting_for_user","CHILD_DELIVERY_CONFLICT_DECISION"]]) {
    const waiting = await f.park(f.update(phase),code);
    assert.equal(await f.shadow.deliveryBlocked(waiting,f.mailbox),null);
  }
  assert.equal(f.effects().length,0);
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_mailbox_messages WHERE source_id=?",[f.operation.operationId]).n,0);
  assert.equal(f.store.selectOne("SELECT subject FROM coordination_waits WHERE owner=? AND condition='job_change'",
    [f.operation.operationId]).subject,f.job.id);
});

for (const provider of ["codex-app-server","claude-sdk","openclacky"]) {
  test(`a shadow can inspect a pinned merge and route its review separately from ordinary messages (${provider})`, async t => {
    const f = await blockedMergeFixture(t, provider);
    const mailbox = {mailboxMessageId:"review"};
    assert.equal(await f.turns.enabled(f.reference,mailbox),false);
    assert.equal(await f.turns.enabled(f.reference,{...mailbox,coordinationPurpose:"shadow_delivery_blocked"}),false);
    assert.equal(await f.turns.enabled(f.reference,{...mailbox,coordinationPurpose:"shadow_report"}),true);
    const mail = await f.shadow.deliveryBlocked(f.operation,f.mailbox);
    const row = (await f.mailbox.raw(f.reference.logicalSessionId,mail.messageId));
    const first = await f.start(f.store.getAgentTask(row.operation_id), f.timeout);
    assert.ok(first.continuation);
    let input;
    await f.start(f.store.getAgentTask(first.continuation.operationId), request => {
      input = request;
      return {text:JSON.stringify({kind:"discussion",items:[],reply:"请在原合并作业中处理冲突。"})};
    });
    assert.equal(input.executionPolicy,"no-tools");
    const block = JSON.parse(input.prompt).deliveryBlock;
    assert.equal(block.gitJobId,f.job.id);
    assert.deepEqual(block.conflictFiles,["packages/data/api.ts"]);
    assert.match(block.recoveryAction,/在会话中解决冲突/);
    assert.deepEqual(f.delivered,[]);
  });
}

test("untracked collision routes pinned file choices and an owned target to the shadow", async t => {
  const f = await blockedMergeFixture(t,"codex-app-server");
  const code = "UNTRACKED_MERGE_DECISION_REQUIRED";
  const collisionReview = {source:f.git.headOid,targetPath:"/repo/parent",identicalCount:3,differentFiles:["packages/data/api.ts"]};
  f.operation.errorCode = code;
  f.store.db.run("UPDATE child_session_delivery_operations SET error_code=? WHERE operation_id=?",[code,f.operation.operationId]);
  const paused = f.store.updateWorktreeIntegrationJob(f.job.id,{phase:"failed",details:{...f.job.details,
    failureDiagnostic:{code,sourceWorktreeId:f.git.worktreeId,targetWorktreeId:f.git.parentWorktreeId,collisionReview}}});
  const {ownedPausedConflictTarget} = await import("../src/application/worktreeExecutionBarrier.mjs");
  assert.equal(ownedPausedConflictTarget(f.store,f.parent.id,paused),f.git.parentWorktreeId);
  const mail = await f.shadow.deliveryBlocked(f.operation,f.mailbox);
  const row = await f.mailbox.raw(f.reference.logicalSessionId,mail.messageId);
  let prompt;
  await f.start(f.store.getAgentTask(row.operation_id), request=>{
    prompt=JSON.parse(request.prompt);
    return {text:JSON.stringify({kind:"discussion",items:[],reply:"请比较文件差异。"})};
  });
  assert.deepEqual(prompt.deliveryBlock.collisionReview,collisionReview);
  assert.match(prompt.deliveryBlock.recoveryAction,/逐文件比较/);
});

test("a parent can grant a child its paused merge target and the grant expires with the job", async t => {
  const {assignedConflictTargets, ownedPausedConflictTarget} = await import("../src/application/worktreeExecutionBarrier.mjs");
  const f = await blockedMergeFixture(t);
  const task = f.store.getWorkerSession(f.operation.workerSessionId);
  const send = conflictJobId => f.coordinator.acceptDispatch(f.source,{items:[{
    action:"send",workerSessionId:task.id,text:"Resolve the assigned merge",idempotencyKey:"conflict:"+conflictJobId,conflictJobId
  }]});
  await assert.rejects(send("unknown-job"),{code:"CONFLICT_TARGET_UNAVAILABLE"});
  await send(f.job.id);
  for (const [id,path] of [[f.git.parentWorktreeId,"/parent"],["tree:nested-target","/child-target"]]) {
    f.store.db.run("INSERT INTO git_worktrees(worktree_id,repository_id,path,availability,inventory_version,observed_at) VALUES(?,?,?,'available','1',?)",
      [id,f.git.repositoryId,path,new Date().toISOString()]);
  }
  f.store.db.run("UPDATE logical_sessions SET active_workspace_id=? WHERE legacy_session_id=?",["tree:nested-target",task.legacy_session_id]);
  const nestedJob = {...f.job,id:"nested-job",details:{...f.job.details,plan:{...f.job.details.plan,targetWorktreeId:"tree:nested-target"}}};
  assert.equal(ownedPausedConflictTarget(f.store,f.parent.id,nestedJob),"tree:nested-target");
  assert.deepEqual(assignedConflictTargets(f.store,task,f.source.sessionId),[]);
  assert.deepEqual(assignedConflictTargets(f.store,task,task.legacy_session_id),[{jobId:f.job.id,path:"/parent"}]);
  f.store.updateWorktreeIntegrationJob(f.job.id,{status:"completed",phase:"completed"});
  assert.deepEqual(assignedConflictTargets(f.store,task,task.legacy_session_id),[]);
});

test("restart restores the original unsent conflict notice once, including one created by an older host", async t => {
  const f = await blockedMergeFixture(t);
  const shadowId=f.reference.logicalSessionId, op=f.operation;
  const initial=(await f.mailbox.receiveEvent({recipientSessionId:shadowId,sourceType:"background",sourceId:op.operationId,
    intent:"response_required",priority:5,idempotencyKey:`delivery-blocked:${op.operationId}:${op.errorCode}`,body:"旧版交付提示",
    authorization:{ownerLogicalSessionId:shadowId,sourceId:op.operationId,purpose:"shadow_delivery_blocked",shadowDeliveryId:op.operationId}}));
  const id=(await f.mailbox.raw(shadowId,initial.messageId)).operation_id, project=f.store.getAgentTask(id);
  f.store.updateAgentTask(id,{lastError:"Git conflict",source:{...project.source,dispatchBlock:{kind:"waiting",code:"WORKTREE_CONFLICT_OR_RECOVERY"}}});
  f.store.reconcileInterruptedSessionExecutionAtStartup();
  assert.equal(f.store.getAgentTask(id).status,"failed");
  const interruption = f.store.getAgentTask(id).lastError;
  assert.equal(interruption, `Git conflict; ${RESTART_INTERRUPTION}`);
  assert.equal(f.store.getAgentTask(id).executionEvidence.restartRecovery.state,"not_sent");
  const wakeCount = () => f.store.selectOne(`SELECT COUNT(*) AS count FROM event_outbox
    WHERE topic='coordination-effects:v1' AND event_type='queue.wake'
    AND json_extract(payload_json,'$.input.sessionId')=? AND json_extract(payload_json,'$.input.operationId')=?`,
    [f.reference.sessionId,id]).count;
  const beforeWake = wakeCount();
  await Promise.all([(await f.shadow.deliveryBlocked(op,f.mailbox)),(await f.shadow.deliveryBlocked(op,f.mailbox))]);
  assert.equal(wakeCount(), beforeWake + 1);
  assert.equal((await f.mailbox.get(shadowId,initial.messageId)).body,"旧版交付提示");
  assert.equal(f.store.getAgentTask(id).status,"queued");
  assert.equal(f.store.getAgentTask(id).source.dispatchBlock,undefined);
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_mailbox_messages WHERE source_id=?",[op.operationId]).n,1);
  f.store.updateAgentTask(id,{source:{...project.source,mailboxDispatchAttempted:true}});
  f.store.reconcileInterruptedSessionExecutionAtStartup();
  await f.shadow.deliveryBlocked(op,f.mailbox);
  assert.equal(f.store.getAgentTask(id).status,"queued");
  assert.equal(f.store.getAgentTask(id).executionEvidence.restartRecovery.state,"awaiting_provider_receipt");
  assert.equal(wakeCount(),beforeWake + 1);
  // A legacy writer's failed status and old restart suffix cannot override the
  // durable uncertainty, even if its stale source omits the dispatch flag.
  f.store.updateAgentTask(id,{status:"failed",source:project.source,lastError:interruption});
  await f.shadow.deliveryBlocked(op,f.mailbox);
  assert.equal(f.store.getAgentTask(id).status,"failed");
  assert.equal(wakeCount(),beforeWake + 1);
  f.store.updateAgentTask(id,{status:"cancelled",source:project.source,cancellation:{actor:"user",reason:"user stop"}});
  await f.shadow.deliveryBlocked(op,f.mailbox);
  assert.equal(f.store.getAgentTask(id).status,"cancelled");
  f.store.updateWorktreeIntegrationJob(f.job.id,{phase:"awaiting_session_idle",details:{...f.job.details,waitingForSession:{code:"TASK_HIERARCHY_BUSY"}}});
  assert.equal(await f.shadow.deliveryBlocked(op,f.mailbox),null);
  assert.equal((await f.coordinator.pendingShadowReview(shadowId,initial.messageId)),false);
  assert.equal(wakeCount(),beforeWake + 1);
});

for (const provider of ["codex-app-server", "claude-sdk", "openclacky"]) {
  test(`a shadow resumes a first-round timeout and reviews the original child once (${provider})`, async t => {
    const f = await shadowReviewTimeoutFixture(t, provider);
    const first = await f.start(f.root, f.timeout);
    const resume = f.store.getAgentTask(first.continuation.operationId);
    assert.equal(resume.source.coordinationContinuation.successfulReads, 0);
    assert.equal(resume.source.coordinationContinuation.originalSource.mailboxMessageId, f.root.source.mailboxMessageId);
    const ordinary = f.store.enqueueAgentTask({operationId:"ordinary-message", sessionId:f.source.sessionId,
      agentId:f.root.agentId, kind:"user", priority:100, text:"普通消息", source:{type:"desktop"}});
    const registrations = [];
    await reconcileStartupQueue(f.store, (sessionId, id) => {
      assert.equal(f.store.getAgentTask(ordinary.operationId).status, "queued");
      assert.equal(f.store.getAgentTask(id).status, "queued");
      registrations.push([sessionId, id]);
    });
    assert.deepEqual(registrations, [[f.reference.sessionId, resume.operationId], [f.source.sessionId, ordinary.operationId]]);
    assert.equal(new Set(registrations.map(([, id]) => id)).size, 2, "each original operation registers once");
    const ordinaryBeforeResume = f.store.getAgentTask(ordinary.operationId);
    await f.start(resume, input => {
      assert.equal(input.timeoutMs, 300_000);
      f.advance(140_000);
      return {text:JSON.stringify({kind:"discussion",items:[],reply:"已核对交付",progressUpdates:[
        {workerSessionId:f.dispatch.target_worker_session_id,summary:"已核对",outcome:"ready"}]})};
    });
    await nextTick();
    assert.deepEqual(f.delivered, [f.dispatch.target_worker_session_id]);
    assert.equal((await f.coordinator.listForParent(f.parent.id)).length, 1);
    assert.deepEqual(f.store.getAgentTask(ordinary.operationId), ordinaryBeforeResume, "shadow continuation does not claim or rewrite the user's queued message");
    assert.deepEqual(f.store.listAgentTasksForSession(f.source.sessionId).map(task => task.operationId), [ordinary.operationId]);
  });
}

test("startup restores both review operations failed by an older restart sweep under their original mailbox IDs", async t => {
  const f = await shadowReviewTimeoutFixture(t);
  const second = await f.finish("second_review");
  (await f.coordinator.flushReports());
  const secondMail = (await f.mailbox.raw(f.reference.logicalSessionId, (await f.coordinator.get(second)).report_message_id));
  const roots = [f.root, f.store.getAgentTask(secondMail.operation_id)];
  const ids = [];
  for (const root of roots) ids.push((await f.start(root, f.timeout)).continuation.operationId);
  const notices = ids.map(id => f.store.getAgentTask(id).source.mailboxMessageId);
  f.store.reconcileInterruptedSessionExecutionAtStartup();
  for (const id of ids) assert.equal(f.store.getAgentTask(id).status, "failed");
  assert.equal((await f.turns.recoverPendingShadowReviews(() => assert.fail("wrong parent"), "logical:other")), 0);
  for (let restart = 0; restart < 2; restart++) {
    const queued = [];
    await reconcileStartupQueue(f.store, (sessionId, id) => {
      assert.equal(sessionId, f.reference.sessionId);
      assert.equal(f.store.getAgentTask(id).status, "queued");
      queued.push(id);
    });
    assert.deepEqual(queued.sort(), [...ids].sort());
    assert.deepEqual(ids.map(id => f.store.getAgentTask(id).source.mailboxMessageId), notices);
  }
  assert.equal((await f.turns.recoverPendingShadowReviews(() => assert.fail("already queued"), "session:parent")), 0);
  assert.equal((await f.coordinator.listForParent(f.parent.id)).length, 2);
  for (const root of roots) assert.equal(f.store.getAgentTask(root.operationId).status, "completed");
  assert.deepEqual(f.delivered, []);
});

test("a second restart preserves a review handed off from an interrupted host read", async t => {
  const f = await shadowReviewTimeoutFixture(t);
  const ref = f.reference, turnId = `coordination:${f.root.source.mailboxMessageId}`;
  f.store.upsertSessionTurn({sessionId:ref.sessionId,bindingId:ref.bindingId,
    routingVersion:ref.routingVersion,turnId,executionStatus:"running"});
  f.store.updateAgentTask(f.root.operationId, {status:"running",targetTurnId:turnId,source:{...f.root.source,
    coordinationContinuation:{version:1,rootTurnId:turnId,rootBindingId:ref.bindingId,segment:0,phase:"reading",
      logicalSessionId:ref.logicalSessionId,workerSessionId:f.parent.id,projectId:f.project.id,originalSource:f.root.source,
      message:f.root.text,readResults:[],pendingQueries:[],successfulReads:0}}});
  for (let restart = 0; restart < 2; restart++) {
    const queued = [];
    await reconcileStartupQueue(f.store, (_session, id) => queued.push(id));
    assert.deepEqual(queued, [turnId+":continue:1"]);
    assert.equal(f.store.getAgentTask(queued[0]).status, "queued");
  }
  assert.equal((await f.mailbox.raw(ref.logicalSessionId, f.root.source.mailboxMessageId)).disposition, "pending");
  await f.start(f.store.getAgentTask(turnId+":continue:1"), () => ({
    text:JSON.stringify({kind:"discussion",items:[],reply:"已核对",progressUpdates:[
      {workerSessionId:f.dispatch.target_worker_session_id,summary:"已核对",outcome:"ready"}]})
  }));
  await nextTick();
  assert.deepEqual(f.delivered, [f.dispatch.target_worker_session_id]);
});

for (const reason of ["dispatch attempted", "user cancelled", "ignored notice", "retired result", "different failure"]) {
  test(`startup keeps an interrupted review retired for ${reason}`, async t => {
    const f = await shadowReviewTimeoutFixture(t);
    const first = await f.start(f.root, f.timeout);
    const op = f.store.getAgentTask(first.continuation.operationId);
    f.store.reconcileInterruptedSessionExecutionAtStartup();
    if (reason === "dispatch attempted") f.store.updateAgentTask(op.operationId, {source:{...op.source,mailboxDispatchAttempted:true}});
    if (reason === "user cancelled") f.store.updateAgentTask(op.operationId, {status:"cancelled",cancellation:{actor:"user",reason:"stop"}});
    if (reason === "ignored notice") f.store.db.run("UPDATE session_mailbox_messages SET disposition='ignored' WHERE operation_id=?", [op.operationId]);
    if (reason === "retired result") (await f.coordinator.update(f.dispatch.dispatch_id, {status:"failed",error_code:"OUTCOME_CHANGED"}));
    if (reason === "different failure") f.store.updateAgentTask(op.operationId, {lastError:"unrelated failure"});
    await reconcileStartupQueue(f.store, () => assert.fail("this review must not be registered"));
    assert.equal(f.store.getAgentTask(op.operationId).status, reason === "user cancelled" ? "cancelled" : "failed");
  });
}

test("a second stalled inspection exposes the real reason and a scoped manual recovery; retired results cannot be replayed", async t => {
  const f = await shadowReviewTimeoutFixture(t);
  const first = await f.start(f.root, f.timeout);
  const resumed = f.store.getAgentTask(first.continuation.operationId);
  const failed = await f.start(resumed, f.timeout);
  assert.equal(failed.continuation, undefined);
  assert.equal((await f.shadow.summary("session:parent")).recoveryReason, "COORDINATION_MODEL_TIMEOUT");
  f.coordinator.unresolvedReviewError = async mainId => (await f.turns.recoverableShadowReviews(mainId)).next().value?.code;
  (await f.coordinator.onRuntimeEvent("AgentWorkCompleted", {task:f.store.getAgentTask(f.root.operationId)}));
  assert.equal((await f.shadow.summary("session:parent")).canRecover, true);
  const registrations = [];
  const register = (_session, op) => registrations.push(op);
  assert.equal((await f.turns.recoverPendingShadowReviews(register)), 0);
  assert.equal((await f.turns.recoverPendingShadowReviews(register, "logical:other")), 0);
  assert.equal((await f.turns.recoverPendingShadowReviews(register, "session:parent")), 1);
  assert.equal((await f.turns.recoverPendingShadowReviews(register, "session:parent")), 0);
  (await f.coordinator.update(f.dispatch.dispatch_id, {status:"failed",error_code:"OUTCOME_CHANGED"}));
  await f.start(f.store.getAgentTask(registrations[0]), () => assert.fail("an outdated inspection cannot call the planner"));
  assert.equal(f.store.getAgentTask(registrations[0]).status, "completed");
  assert.deepEqual(f.delivered, []);
});

for (const scenario of ["before admission", "uncertain admission", "cancelled", "already in delivery"]) {
 test(`startup recovery of a historical first-round review: ${scenario}`, async t => {
  const f = await shadowReviewTimeoutFixture(t);
  const ref = f.reference, turnId = `coordination:${f.root.source.mailboxMessageId}`;
  const saved = {version:1,rootTurnId:turnId,rootBindingId:ref.bindingId,segment:0,workerSessionId:f.parent.id,projectId:f.project.id,
    logicalSessionId:ref.logicalSessionId,originalSource:f.root.source,message:f.root.text,readResults:[],pendingQueries:[],successfulReads:0,phase:"failed"};
  f.store.updateAgentTask(f.root.operationId, {status:"failed",targetTurnId:turnId,source:{...f.root.source,coordinationContinuation:saved}});
  const message = scenario === "uncertain admission" ? "已尝试受理操作，请核对实际回执。"
    : "第 1 轮模型规划超时（本次预算 120 秒）。已成功完成 0 次只读查询。本轮尚未受理新的派发或清理操作。";
  f.store.upsertSessionTurn({sessionId:ref.sessionId,bindingId:ref.bindingId,
    routingVersion:ref.routingVersion,turnId,executionStatus:scenario === "cancelled" ? "cancelled" : "failed",
    failure:{code:"COORDINATION_MODEL_TIMEOUT",message}});
  if (scenario === "already in delivery") {
    const now = new Date().toISOString();
    f.store.db.run(`INSERT INTO child_session_delivery_operations
      (operation_id,child_worker_session_id,parent_worker_session_id,project_id,approval_operation_id,snapshot_json,actor_json,created_at,updated_at)
      VALUES ('user-delivery',?,?,?,'user-approval','{}','{}',?,?)`, [f.dispatch.target_worker_session_id,f.parent.id,f.project.id,now,now]);
  }
  const registrations = [];
  const register = (_session, op) => registrations.push(op);
  await reconcileStartupQueue(f.store, register);
  assert.deepEqual(registrations, scenario === "before admission" ? [turnId+":continue:1"] : []);
  if (registrations.length) assert.equal(f.store.getAgentTask(registrations[0]).status, "queued");
  assert.equal(f.store.getAgentTask(f.root.operationId).status, "failed");
  assert.equal((await f.turns.recoverPendingShadowReviews(register)), 0);
  assert.deepEqual(f.delivered, []);
 });
}

test("startup releases a cancelled coordination receipt and restores only the original unsent shadow review", async t => {
  const f = await shadowReviewTimeoutFixture(t);
  const { sessionId, bindingId, routingVersion } = f.reference;
  const turnId = "coordination:interrupted-read";
  const deliveryId = "delivery:interrupted-read";
  f.store.upsertSessionTurn({sessionId,bindingId,routingVersion,turnId,executionStatus:"cancelled",
    failure:{code:"COORDINATION_READ_INTERRUPTED"}});
  f.store.messageDeliveryRepository.insertUserMessageDelivery({sessionId,deliveryId,messageId:"old-read",
    binding:f.store.getAgentSessionBinding(bindingId),source:{type:"mailbox_event"},createdAt:new Date().toISOString()});
  f.store.updateMessageDelivery(deliveryId,{status:"processing",providerTurnId:turnId});
  const { operationId, source } = f.root;
  f.store.updateAgentTask(operationId,{status:"failed",startedAt:new Date().toISOString(),
    source:{...source,dispatchBlock:{code:"SESSION_BUSY",kind:"rejected",message:"busy"}}});
  f.store.updateMessageDelivery(source.deliveryId,{status:"failed",lastError:"busy"});
  for (let i = 0; i < 2; i++) {
    const ids = [];
    await reconcileStartupQueue(f.store, (_,id) => ids.push(id));
    assert.equal(f.store.getMessageDelivery(deliveryId).status,"cancelled");
    assert.deepEqual(ids,[operationId]);
    assert.equal(f.store.getMessageDelivery(source.deliveryId).status,"queued");
    assert.equal(f.store.getAgentTask(operationId).startedAt,null);
  }
});

test("a legacy shadow checklist receipt is closed only for its original plan generation",async t=>{
  const f=await shadowReviewTimeoutFixture(t);
  const op=f.root, id=op.source.deliveryId;
  const token={planId:"plan:shadow",generation:5};
  f.store.db.run(`UPDATE session_mailbox_messages SET authorization_json=json_set(authorization_json,
    '$.purpose','checklist_continuation','$.planId',?,'$.generation',4) WHERE message_id=?`,[token.planId,id]);
  f.store.db.run(`UPDATE agent_operations SET status='failed',source_json=json_set(source_json,
    '$.coordinationPurpose','checklist_continuation','$.checklistContinuation',json(?)),execution_evidence_json=? WHERE operation_id=?`,
    [JSON.stringify(token),JSON.stringify({restartRecovery:{state:"not_sent",code:"PROCESS_RESTART_NOT_DISPATCHED"}}),op.operationId]);
  f.store.db.run(`UPDATE message_deliveries SET source_json=json_set(json_remove(source_json,'$.coordinationPurpose'),
    '$.checklistContinuation',json(?)) WHERE delivery_id=?`,[JSON.stringify(token),id]);
  const recover=()=>reconcileStartupQueue(f.store,(_,queued)=>assert.notEqual(queued,op.operationId));
  await recover();
  assert.equal(f.store.getMessageDelivery(id).status,"queued");
  f.store.db.run("UPDATE session_mailbox_messages SET authorization_json=json_set(authorization_json,'$.generation',5) WHERE message_id=?",[id]);
  await recover();
  assert.equal(f.store.getMessageDelivery(id).status,"failed");
  assert.equal(f.store.getAgentTask(op.operationId).status,"failed");
});

test("a shadow report claimed before dispatch never waits for a nonexistent receipt", async t => {
  const f = await shadowReviewTimeoutFixture(t);
  const {operationId,source} = f.root;
  f.store.claimAgentTask(operationId);
  assert.equal(f.store.getAgentTask(operationId).status,"running");
  for (let boot=0;boot<2;boot++) {
    const queued = [];
    await reconcileStartupQueue(f.store, (_,id)=>queued.push(id));
    assert.deepEqual(queued,[operationId]);
    const work = f.store.getAgentTask(operationId);
    assert.equal(work.status,"queued");
    assert.equal(work.startedAt,null);
    assert.equal(work.executionEvidence?.restartRecovery,undefined);
    assert.equal(f.store.getMessageDelivery(source.deliveryId).attemptCount,0);
  }
});

test("startup never replays a busy shadow review with dispatch evidence", async t => {
  const f = await shadowReviewTimeoutFixture(t);
  const { operationId, source } = f.root;
  f.store.updateAgentTask(operationId,{status:"failed",source:{...source,dispatchBlock:{code:"SESSION_BUSY"}}});
  f.store.updateMessageDelivery(source.deliveryId,{status:"failed",attemptCount:1});
  await reconcileStartupQueue(f.store, () => assert.fail("attempted delivery must not be replayed"));
  assert.equal(f.store.getMessageDelivery(source.deliveryId).status,"failed");
});

test('restart restores only interrupted read checkpoints, never an uncertain write admission',async t=>{
 const f=await restrictedFixture(t);const ref=f.reference();
 f.store.upsertSessionTurn({sessionId:ref.sessionId,bindingId:ref.bindingId,routingVersion:ref.routingVersion,turnId:'coordination:root',executionStatus:'completed'});
 const checkpoint={version:1,rootTurnId:'coordination:root',rootBindingId:ref.bindingId,segment:0,workerSessionId:f.parent.id,projectId:f.project.id,
  logicalSessionId:ref.logicalSessionId,message:'查询',originalSource:{type:'desktop'},readResults:[],pendingQueries:[],successfulReads:0,phase:'reading'};
 const old=(await f.turns.queueContinuation(ref,checkpoint));
 const hostTurn=`coordination:${old.operationId}`;
 f.store.updateMessageDelivery(old.source.deliveryId,{status:"processing",providerTurnId:hostTurn});
 f.store.upsertSessionTurn({sessionId:ref.sessionId,bindingId:ref.bindingId,routingVersion:ref.routingVersion,turnId:hostTurn,executionStatus:'running'});
 f.store.updateAgentTask(old.operationId,{status:'running',targetTurnId:hostTurn});
 const registered=[];(await f.turns.recover((_session,id)=>registered.push(id)));
 assert.equal(f.store.getAgentTask(old.operationId).status,'cancelled');assert.equal(registered.length,1);
 const next=f.store.getAgentTask(registered[0]);assert.equal(next.source.coordinationContinuation.segment,2);
 assert.equal(f.store.getSessionTurn(ref.sessionId,ref.bindingId,hostTurn).execution_status,'cancelled');
 assert.equal(f.store.getMessageDelivery(old.source.deliveryId).status,'cancelled');
 f.store.updateAgentTask(next.operationId,{status:'running',source:{...next.source,coordinationContinuation:{...next.source.coordinationContinuation,phase:'admitting'}}});
 registered.length=0;(await f.turns.recover((_session,id)=>registered.push(id)));assert.equal(registered.length,0);
 assert.equal(f.store.getAgentTask(next.operationId).status,'running');
});

test('continuation checkpoints survive SQLite close and reopen without an in-memory queue',async t=>{
 let clock=0;const f=await restrictedFixture(t,'codex-app-server',true,{now:()=>clock,durableStore:true});
 f.run(async input=>{if(!JSON.parse(input.prompt).readResults.length)return {text:JSON.stringify({kind:'read',reply:'',items:[],queries:[readQuery('list_children')]})};
 clock=300000;throw Object.assign(new Error('timeout'),{code:'BACKGROUND_TIMEOUT'});});
 const result=await f.application.sendMessage(f.source.sessionId,'重启后继续查询',{idempotencyKey:'durable-continuation'});
 const paths={dbPath:f.store.dbPath,configPath:f.store.configPath};
 const baseReference=f.reference();
 await f.store.close();
 const restored=new CorptieStore({...paths,manageProcessEnvironment:false});
 try {
  await restored.initialize({resolveDataPath:false});
  const operation=(await restored.getAgentTask(result.continuation.operationId));
  assert.equal(operation.source.coordinationContinuation.readResults.length,1);
  const reference=()=>{const route=restored.getLogicalSessionByLegacySessionId(f.source.sessionId);return {...baseReference,bindingId:route.activeBinding.bindingId};};
  const mailbox=new SessionMailboxService({store:restored});
  const turns=new CoordinationTurnService({store:projectWorkspaceTestStore(restored),registry:f.turns.registry,dispatch:{mailbox,listForParent:()=>[]},resolveReference:reference,
   planner:{run:async input=>{assert.equal(JSON.parse(input.prompt).message,'重启后继续查询');return {text:JSON.stringify({kind:'discussion',reply:'已恢复',items:[]})};}}});
  const queued=[];(await turns.recover((_session,id)=>queued.push(id)));assert.deepEqual(queued,[operation.operationId]);
  const receipt=await turns.send(reference(),operation.text,{idempotencyKey:operation.operationId,options:{agentTask:operation}});
  assert.equal((await restored.getSessionItem(reference().sessionId,`${receipt.turnId}:result`)).text,'已恢复');
 } finally {await restored.close();}
});

test('the original queued request checkpoints reads and marks write admission before dispatch',async t=>{
 const f=await restrictedFixture(t),ref=f.reference();
 const operation=f.store.enqueueAgentTask({operationId:'original-coordination-request',agentId:f.role.agentId,
  sessionId:ref.sessionId,kind:'user',priority:100,text:'开发原请求',source:{type:'desktop',messageId:'user:original'}});
 f.store.updateAgentTask(operation.operationId,{status:'running'});
 const accept=f.coordinator.acceptDispatch.bind(f.coordinator);
 Object.defineProperty(f.coordinator, "acceptDispatch", {value:(...args)=>{
  assert.equal(f.store.getAgentTask(operation.operationId).source.coordinationContinuation.phase,'admitting');
  return accept(...args);
 }});
 f.run(async input=>{
  const saved=f.store.getAgentTask(operation.operationId).source.coordinationContinuation;
  assert.equal(saved.phase,'reading');assert.equal(saved.message,'开发原请求');
  if(!JSON.parse(input.prompt).readResults.length) return {text:JSON.stringify({kind:'read',reply:'',items:[],queries:[readQuery('list_children')]})};
  assert.equal(saved.readResults.length,1);
  return {text:JSON.stringify(f.instruction())};
 });
 await f.application.sendMessage(ref.sessionId,operation.text,{idempotencyKey:'original-checkpoint',source:operation.source,options:{agentTask:operation}});
 const saved=f.store.getAgentTask(operation.operationId).source.coordinationContinuation;
 assert.equal(saved.phase,'settled');assert.deepEqual(saved.originalSource,{type:'desktop',messageId:'user:original'});
 assert.ok(Buffer.byteLength(JSON.stringify(saved))<32000);
});

test('continuations stay behind an already queued direct-user instruction',async t=>{
 const f=await restrictedFixture(t),ref=f.reference();
 f.store.upsertSessionTurn({sessionId:ref.sessionId,bindingId:ref.bindingId,routingVersion:ref.routingVersion,
  turnId:'coordination:priority',executionStatus:'completed'});
 const continuation=(await f.turns.queueContinuation(ref,{version:1,rootTurnId:'coordination:priority',rootBindingId:ref.bindingId,segment:0,
  workerSessionId:f.parent.id,projectId:f.project.id,logicalSessionId:ref.logicalSessionId,message:'继续查询',readResults:[],pendingQueries:[],phase:'reading'}));
 f.store.enqueueAgentTask({operationId:'new-user-instruction',agentId:f.role.agentId,sessionId:ref.sessionId,kind:'user',
  priority:50,text:'新的指令',source:{type:'desktop'}});
 assert.deepEqual(f.store.listQueuedAgentTasksForSession(ref.sessionId).map(row=>row.operationId),['new-user-instruction',continuation.operationId]);
});
for (const provider of ["codex-app-server", "claude-sdk", "openclacky"]) {
  test(`${provider}: dispatch separate checklist items to concurrent children without completing parent items`, async t => {
    const f = await fixture(t, provider);
    const checklist = new ExecutionChecklistService({ store: f.store });
    const logical = f.store.getLogicalSessionByLegacySessionId(f.source.sessionId);
    const context = { logicalSessionId: logical.logicalSessionId, bindingId: f.source.providerBindingId, turnId: "parent-turn" };
    let serial = 0;
    const update = input => {
      const plan = checklist.read(f.parent.id);
      return checklist.mutate(f.parent.id, { operationId: `link:${++serial}`, planId: plan?.planId,
        expectedRevision: plan?.revision ?? 0, ...input }, context);
    };
    update({ action: "create", steps: [{ text: "API" }, { text: "UI" }, { text: "Final verification" }] });
    const steps = checklist.read(f.parent.id).steps;
    const receipt = (await f.coordinator.acceptDispatch(f.source, { items: [f.item("api"), f.item("ui")] }));
    for (const [index, dispatch] of receipt.dispatches.entries()) {
      update({ action: "assign", itemIds: [steps[index].stepId], dispatchId: dispatch.dispatchId });
    }
    assert.equal(checklist.read(f.parent.id).completedCount, 0);
    await Promise.all((await Promise.all(receipt.dispatches.map(async d => (await f.coordinator.runDispatch(d.dispatchId))))));
    for (const dispatch of receipt.dispatches) {
      const row = (await f.coordinator.get(dispatch.dispatchId));
      assert.equal(row.status, "queued");
      (await f.coordinator.onRuntimeEvent("AgentWorkStarted", { task: f.store.updateAgentTask(row.operation_id,{status:"running"}) }));
    }
    let shown = checklist.display(checklist.read(f.parent.id));
    assert.deepEqual(shown.steps.slice(0, 2).map(s => s.assignment.status), ["running", "running"]);
    assert.notEqual(shown.steps[0].assignment.workerSessionId, shown.steps[1].assignment.workerSessionId);
    const first = (await f.coordinator.get(receipt.dispatches[0].dispatchId));
    const firstChild = f.store.getWorkerSession(first.target_worker_session_id);
    const firstSession = f.store.getSession(firstChild.legacy_session_id);
    f.store.upsertSession({ ...firstSession, status: "completed", executionStatus: "completed" });
    (await f.coordinator.onRuntimeEvent("AgentWorkCompleted", { task: f.store.updateAgentTask(first.operation_id,{status:"completed"}) }));
    shown = checklist.display(checklist.read(f.parent.id));
    assert.equal(shown.steps[0].assignment.status, "completed");
    assert.equal(shown.steps[1].assignment.status, "running");
    assert.equal(shown.completedCount, 0);
    update({ action: "status", itemId: steps[0].stepId, status: "completed" });
    assert.equal(checklist.read(f.parent.id).completedCount, 1);
    assert.equal(f.starts.length, 2);
  });
}

test('ten minutes of busy/batch/cancel telemetry creates no parent conversation or mailbox work',async t=>{
 const f=await fixture(t);
 const accepted=(await f.coordinator.acceptDispatch(f.source,{items:[f.item('quiet-status')]}));
 const id=accepted.dispatches[0].dispatchId;await f.coordinator.runDispatch(id);
 const operation=f.store.getAgentTask((await f.coordinator.get(id)).operation_id);
 for(let minute=0;minute<10;minute++) {
  for(const code of ['SESSION_BUSY','CHANNEL_BATCH_WAIT']) {
   const project={...operation,source:{...operation.source,dispatchBlock:{code,message:code,kind:'waiting'}}};
   (await f.coordinator.onRuntimeEvent('AgentWorkDispatchBlocked',{task:project,reason:project.source.dispatchBlock}));
   (await f.mailbox.reportDispatchBlock(project));(await f.coordinator.flushReports());
  }
 }
 (await f.coordinator.onRuntimeEvent('AgentWorkCompleted',{task:f.store.updateAgentTask(operation.operationId,{status:'cancelled'})}));(await f.coordinator.flushReports());
 assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_mailbox_messages WHERE recipient_session_id='session:parent'").n,0);
 assert.equal((await f.coordinator.get(id)).status,'cancelled');
});

test('a completed host round without a final result does not manufacture a delivery',async t=>{
 const f=await fixture(t);
 const accepted=(await f.coordinator.acceptDispatch(f.source,{items:[f.item('no-result')]}));
 const id=accepted.dispatches[0].dispatchId;await f.coordinator.runDispatch(id);
 const operation=f.store.updateAgentTask((await f.coordinator.get(id)).operation_id,{status:'completed',targetTurnId:'round:ended'});
 (await f.coordinator.onRuntimeEvent('AgentWorkCompleted',{task:operation}));(await f.coordinator.flushReports());
 assert.equal((await f.coordinator.get(id)).status,'completed');
 assert.equal((await f.coordinator.get(id)).report_message_id,null);
 assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_mailbox_messages WHERE recipient_session_id='session:parent'").n,0);
});

test("late operation events cannot replace a stored completion or emit its result twice", async t => {
  const f = await fixture(t);
  const {shadow_session_id:reportRecipient} = await f.shadow.ensure("session:parent");
  f.store.db.run("UPDATE sessions SET status='idle' WHERE id=?",[f.source.sessionId]);
  const admission = (await f.coordinator.acceptDispatch(f.source,{items:[f.item("late-events")]}));
  const id = admission.dispatches[0].dispatchId;
  await f.coordinator.runDispatch(id);
  const row = (await f.coordinator.get(id));
  const old = f.store.updateAgentTask(row.operation_id,{status:"running",targetTurnId:"original-turn"});
  const project = f.store.updateAgentTask(row.operation_id,{status:"completed"});
  f.store.upsertTimelineItemProjection(project.sessionId,{id:"final:stable",turnId:"original-turn",type:"agentMessage",text:"交付结果",status:"completed",createdAt:new Date().toISOString()});
  (await f.coordinator.onRuntimeEvent("AgentWorkCompleted",{task:project}));
  (await f.coordinator.flushReports());
  const report = (await f.coordinator.get(id)).report_message_id;
  assert.ok(report);
  (await f.coordinator.onRuntimeEvent("AgentWorkStarted",{task:old}));
  assert.equal((await f.coordinator.get(id)).status,"completed");
  // Recover an interrupted report-link update using the durable result receipt.
  f.store.db.run("UPDATE session_coordination_dispatches SET report_message_id=NULL WHERE dispatch_id=?",[id]);
  const restored = new TaskCoordinationService({store:projectWorkspaceTestStore(f.store),collaboration:f.collaboration,mailbox:f.mailbox});
  (await restored.flushReports());
  assert.equal((await restored.get(id)).report_message_id,report);
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_mailbox_messages WHERE recipient_session_id=?", [reportRecipient]).n,1);
});

test("retry of a cancelled accepted execution reports its original result identity without replay",async t=>{
  const f=await fixture(t);
  const admission=(await f.coordinator.acceptDispatch(f.source,{items:[f.item("cancel-evidence")]}));
  const id=admission.dispatches[0].dispatchId;await f.coordinator.runDispatch(id);
  const row=(await f.coordinator.get(id));
  f.store.updateAgentTask(row.operation_id,{status:"running",targetTurnId:"accepted-turn"});
  const cancelled=f.store.updateAgentTask(row.operation_id,{status:"cancelled",cancellation:{actor:"user",reason:"USER_STOP"}});
  (await f.coordinator.onRuntimeEvent("AgentWorkCompleted",{task:cancelled}));
  const result=(await f.coordinator.retryDispatch(f.source,id));
  assert.equal(result.status,"cancelled");
  assert.equal(result.retryAction,"inspect_original_result");
  assert.equal(result.originalTurnId,"accepted-turn");
  assert.equal(result.executionEvidence.cancellation.reason,"USER_STOP");
  assert.equal(result.executionEvidence.cancellation.phase,"execution_started");
  assert.equal(f.store.getAgentTask(row.operation_id).status,"cancelled");
});

test("an identical final already sent through Channel is linked instead of reported twice",async t=>{
  const f=await fixture(t);f.store.db.run("UPDATE sessions SET status='idle' WHERE id=?",[f.source.sessionId]);
  const admission=(await f.coordinator.acceptDispatch(f.source,{items:[f.item("channel-final")]}));
  const id=admission.dispatches[0].dispatchId;await f.coordinator.runDispatch(id);
  const row=(await f.coordinator.get(id)),project=f.store.updateAgentTask(row.operation_id,{status:"running",targetTurnId:"result-turn"});
  const child=f.store.getLogicalSessionByLegacySessionId(project.sessionId);
  const channels=new SessionChannelService({store:f.store,collaborationCore:f.core});
  const sent=legacyUpwardMessage(channels, {requestingSessionId:child.logicalSessionId,recipientSessionId:"session:parent",body:"实际交付结果",deliveryIntent:"response_required",idempotencyKey:"channel-final"});
  assert.equal(sent.status,"sent");
  f.store.upsertTimelineItemProjection(project.sessionId,{id:"final:channel",turnId:"result-turn",type:"agentMessage",text:"实际交付结果",status:"completed",createdAt:new Date().toISOString()});
  (await f.coordinator.onRuntimeEvent("AgentWorkCompleted",{task:f.store.updateAgentTask(project.operationId,{status:"completed"})}));
  (await f.coordinator.flushReports());
  const receipt=f.store.selectOne("SELECT * FROM coordination_result_receipts WHERE dispatch_id=?",[id]);
  assert.ok(receipt?.channel_message_id);
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_mailbox_messages WHERE recipient_session_id='session:parent'").n,1);
});

test('current execution view reports live operation instead of stale Task completion',async t=>{
 const f=await restrictedFixture(t),child=f.child('统一执行'),meta=f.open('execution-view',child.id);
 f.store.updateWorkerSession(child.id,{executionStatus:'completed'});
 f.store.enqueueAgentTask({operationId:'operation:view',agentId:f.role.agentId,sessionId:meta.sessionId,kind:'user',priority:1,text:'new instruction'});
 f.store.updateAgentTask('operation:view',{status:'running',targetTurnId:'turn:current'});
 const read=new CoordinationReadService({store:projectWorkspaceTestStore(f.store),mailbox:f.mailbox});
 const view=(await read.execute(f.reference(),f.parent.id,readQuery('read_execution',{workerSessionId:child.id})));
 assert.equal(view.status,'running');assert.equal(view.turnId,'turn:current');assert.equal(view.targetOutcome,'not_assessed');
 assert.equal(view.operationId,'operation:view');
});

 test('closed children leave active progress without being counted as delivered',async t=>{
 const f=await fixture(t);
 f.store.db.run("UPDATE logical_sessions SET legacy_session_id=? WHERE session_kind='worker' AND logical_session_id=?",[f.source.sessionId,f.parent.id]);
 const first=f.child('Closing_progress'),second=f.child('Archived_progress');
 f.open('closing-progress',first.id);f.open('archived-progress',second.id);
 const service=f.coordinator.progress;
 await service.adoptManualWorkerSession(first.id);
 const batch=f.store.selectOne('SELECT batch_id FROM coordination_progress_assignments WHERE worker_session_id=?',[first.id]);
 await service.attach(await service.batch(batch.batch_id),[{target_worker_session_id:second.id,dispatch_id:null}]);
 assert.equal((await service.refresh(batch.batch_id)).total,2);
 f.store.db.run('INSERT INTO session_completion_authorizations(operation_id,worker_session_id,project_id,source_type,nonce,validated_at) VALUES(?,?,?,?,?,?)',
 ['progress-close-fixture',first.id,first.project_id,'direct_macos_ui_action','progress-fixture',new Date().toISOString()]);
 f.store.db.run("UPDATE logical_sessions SET lifecycle_state='done', completion_operation_id='progress-close-fixture', completion_source_type='direct_macos_ui_action' WHERE session_kind='worker' AND logical_session_id=?",[first.id]);
 let snapshot=await service.refresh(batch.batch_id);
 assert.equal(snapshot.total,1);assert.equal(snapshot.counts.delivered,0);
 assert.equal((await service.page('session:parent',batch.batch_id)).items[0].workerSessionId,second.id);
 f.store.db.run("UPDATE logical_sessions SET archived=1 WHERE session_kind='worker' AND logical_session_id=?",[second.id]);
 assert.equal((await service.refresh(batch.batch_id)).total,0);
 assert.equal(await service.latest(f.parent.id),null);
 assert.equal(f.store.selectOne('SELECT id FROM session_items WHERE id=?',[`coordination-progress:${batch.batch_id}`]),null);
 assert.equal((await service.page('session:parent',batch.batch_id)).items.length,0);
 assert.equal(f.store.selectOne('SELECT COUNT(*) AS n FROM coordination_progress_assignments WHERE batch_id=?',[batch.batch_id]).n,2);
 });

async function requestFixture(t, providerId = "codex-app-server", nativeRuntime = null) {
  // Cleanup and admission use separate SQLite workers, so they need a shared file.
  const f = await fixture(t, providerId, true);
  f.store.db.run("UPDATE logical_sessions SET legacy_session_id=?,coordination_enabled=1 WHERE session_kind='worker' AND logical_session_id=?", [f.source.sessionId, f.parent.id]);
  const reference = id => {
    const route = f.store.getLogicalSession(id) ?? f.store.getLogicalSessionByLegacySessionId(id);
    return { logicalSessionId: route.logicalSessionId, sessionId: route.legacySessionId,
      bindingId: route.activeBinding.bindingId, routingVersion: route.routingVersion, providerId,
      providerSessionId: route.activeBinding.providerSessionId,
      metadata: { session: f.store.getSession(route.legacySessionId) } };
  };
  let planner = async input => ({ text: JSON.stringify({kind:"discussion",reply:"回答",items:[]}) });
  const events = coordinationEventView(f.store), deleted = [], created = [];
  const codexCreator = createCodexSessionCreator({ collaborationCore: f.core,
    codexRuntime: nativeRuntime ?? { startThread: async input => {
      assert.notEqual(input.executionPolicy, "no-tools");
      assert.notEqual(input.sandbox, "read-only");
      return { thread: { id: `request_${created.length}`, cwd: input.cwd } };
    } }, resolvedNewCodexRuntimeConfig: async input => ({ model: input.model, reasoningLevel: input.reasoningLevel }),
    collaborationThreadOptionsWithAgentContext: () => assert.fail("must not load ordinary Agent tools"),
    codexAppServerSessionCapabilities: () => ({}) });
  const claude = new ClaudeAgentManager({ query: () => assert.fail("creation must not execute a native turn") });
  const registry = { requireCapability: () => {}, supports: () => true, decorateSession: (_provider, session) => session, get: () => ({ descriptor: { metadata: {
    backgroundExecutionPolicies: ["no-tools"], backgroundImages: true } } }),
    invoke: async (provider, capability, input, context) => {
      if (capability === C.SESSION_RESUME) return f.store.getSession(input.sessionId);
      if (capability === C.SESSION_DELETE) { deleted.push(input.logicalSessionId);
        if (nativeRuntime) await nativeRuntime.deleteThread(input.providerSessionId);
        return {}; }
      if (capability === C.BACKGROUND_PROMPT && nativeRuntime) return nativeRuntime.runEphemeralPrompt(input);
      assert.equal(capability, C.SESSION_CREATE, "ordinary Provider execution is forbidden for shadows");
      assert.equal(input.toolHost.actorId, f.role.agentId);
      const session = provider === "codex-app-server" ? await codexCreator.create(input)
        : provider === "claude-sdk" ? claude.start(input) : { id: `provider:request_${created.length}`, title: input.title, status: "idle",
        sessionKind: input.sessionKind, external: { provider, cwd: "/tmp", threadId: `request_${created.length}` } };
      created.push({ session, input, context });
      return session;
    }
  };
  const application = createSessionApplicationComposition({ store: projectWorkspaceTestStore(f.store), agentProviderRegistry: registry,
    sessionBindingRepository: { resolve: reference }, collaborationCore: f.core, emitEvent: () => {},
    assertForkDispatchAllowed: () => {}, assertSessionRecoveryMessageBoundary: () => {},
    resolveContextReferences: () => null, mcpAssignmentRevisionForAgent: () => 0,
    memoryRecallService: {turn: async () => ({memories:[]})},
    toolHostService: {discoveryContext:() => null, prepareSession: (_provider, context) => ({actorId:context.actorId,providerAttachment:{}}) },
    ensureCollaborationAgentForSession: (session, agentId) => f.core.bindSession({ sessionId: session.id, agentId }),
    ...createProviderSessionRouteBootstrap({ store: projectWorkspaceTestStore(f.store),
      normalizeSessionId: id => id, defaultWorkspacePath: () => "/tmp", codexPermissionsForSession: () => ({}) })
  });
  const turns = new CoordinationTurnService({ store:projectWorkspaceTestStore(f.store), dispatch:f.coordinator, resolveReference:reference,
    registry,
    planner:{run: input => { input.onStart?.(); return planner(input); }}, emitEvent:(type,payload,scope)=>events.push({type,payload,scope}) });
  const requests = new CoordinationRequestService({ store:projectWorkspaceTestStore(f.store), turns, resolveReference:reference,
    buildContext:async()=>({prompt:"existing canonical context"}),
    createSession: application.createSession.bind(application),
    deleteSession: application.deleteSession.bind(application),
    emitEvent:(type,payload,scope)=>events.push({type,payload,scope}) });
  turns.requests=requests; f.coordinator.requests=requests;
  const fixtureState={paused:false};
  let dispatcher;
  const startDispatcher=()=>dispatcher??=new CoordinationEffectDispatcher({store:projectWorkspaceTestStore(f.store),concurrency:8,handlers:{
    'coordination.request':input=>requests.executeRequestEffect(input),
    'coordination.request_reclaim':input=>requests.executeReclaimEffect(input),
    'coordination.request_interrupt':input=>requests.executeInterruptEffect(input),
    'coordination.request_recover':({after})=>requests.recover(after),
    'coordination.request_cancel_page':({mainId})=>requests.cancelForMain(mainId)
  }});
  const drainEffects=async()=>{
    // Reclamation is an independent committed effect. Drain and await only
    // these short cleanup actions, never a different held model request.
    const cleanup=new CoordinationEffectDispatcher({store:projectWorkspaceTestStore(f.store),handlers:{
      'coordination.request_reclaim':input=>requests.executeReclaimEffect(input),
      'coordination.request_interrupt':input=>requests.executeInterruptEffect(input)
    }});
    await cleanup.drain();await cleanup.close();
  };
  const close=f.store.close.bind(f.store);f.store.close=async()=>{await dispatcher?.close();return close();};
  const seedRequest=(id,patch)=>{
    const entries=Object.entries(patch),allowed=new Set(['status','phase','response_item_id','delivery_id','dispatch_json']);
    if(entries.some(([key])=>!allowed.has(key)))throw new Error('Unknown fixture request field');
    f.store.db.run(`UPDATE coordination_requests SET ${entries.map(([key])=>key+'=?').join(',')} WHERE request_id=?`,[...entries.map(([,value])=>value),id]);
  };
  return {...f,requests,turns,events,deleted,created,application,registry,reference,drainEffects,seedRequest,
    pumpRequests:()=>startDispatcher().drain(),pauseEffects:()=>{fixtureState.paused=true;},setPlanner:fn=>{planner=fn;},
    admit:async text=>{const row=await requests.admit(reference("session:parent"),{text,images:[]},{type:"desktop",messageId:text});
      if(!fixtureState.paused)await startDispatcher().drain();return row;}};

}

test("native request completion projects one reply even when the terminal event precedes admission", async t => {
  const f = await requestFixture(t);
  f.pauseEffects();
  let native;
  f.requests.nativeSession = {
    sendMessage: async (id, message, context) => {
      await new Promise(resolve => setTimeout(resolve, 1050));
      context.assertDispatchCurrent();
      assert.equal(typeof context.waitForProviderAcknowledgement, "function");
      native = f.reference(id);
      assert.equal(id, native.sessionId);
      assert.match(message.text, /resolve the conflict/);
      const turnId = "provider:resolved", finalItemId = "provider:reply";
      f.store.upsertTimelineItemProjection(id, {id:finalItemId, turnId, bindingId:native.bindingId,
        type:"agentMessage", text:"resolved", status:"completed", createdAt:new Date().toISOString()});
      f.store.upsertSessionTurn({sessionId:id, turnId, bindingId:native.bindingId, routingVersion:native.routingVersion,
        executionStatus:"completed", finalItemId, startedAt:new Date().toISOString(), endedAt:new Date().toISOString()});
      return {bindingId:native.bindingId,turnId};
    }
  };
  const row = await f.admit("resolve the conflict");
  await f.requests.executeRequestEffect({requestId:row.request_id});
  assert.equal((await f.requests.get(row.request_id)).status,"completed");
  await f.requests.settleNativeTurn(native.logicalSessionId, {sessionId:native.sessionId,bindingId:native.bindingId,turnId:"provider:resolved"});
  assert.equal(f.store.getSessionItem(f.source.sessionId,row.request_id+":reply").text,"resolved");
});

test("restart consumes the recorded native turn without resending the request", async t => {
  const f = await requestFixture(t);
  f.pauseEffects();
  let native, sends = 0;
  f.requests.nativeSession = {sendMessage:async id => {
    native = f.reference(id);
    sends++;
    return {bindingId:native.bindingId,turnId:"native:once"};
  }};
  const row = await f.admit("recover my request");
  await f.requests.executeRequestEffect({requestId:row.request_id});
  await f.requests.executeRequestEffect({requestId:row.request_id});
  assert.equal(sends,1);
  const turn = {sessionId:native.sessionId,bindingId:native.bindingId,turnId:"native:once",routingVersion:native.routingVersion};
  f.store.upsertSessionTurn({...turn,executionStatus:"failed",endedAt:new Date().toISOString()});
  await f.requests.settleNativeTurn(native.logicalSessionId,{...turn,turnId:"different"});
  assert.equal((await f.requests.get(row.request_id)).status,"running");
  await f.requests.recover();
  assert.equal((await f.requests.get(row.request_id)).status,"failed");
  assert.equal(sends,1);
});

test("request shadow badge publishes owner deltas when its running count changes", async t => {
  const f = await requestFixture(t);
  f.pauseEffects();
  const first = await f.admit("first"), second = await f.admit("second");
  const ownerRevision = () => f.store.selectOne(
    "SELECT MAX(revision) AS revision FROM state_change_log WHERE entity_type='session' AND entity_id=?",
    [f.source.sessionId]).revision;
  const count = () => f.store.getSession(f.source.sessionId).runningRequestShadowCount;
  assert.equal(count(), 0);
  const before = ownerRevision();
  f.seedRequest(first.request_id, {status: "running"});
  const visible = ownerRevision();
  assert.ok(visible > before);
  assert.equal(count(), 1);
  f.seedRequest(second.request_id, {status: "running"});
  const bothRunning = ownerRevision();
  assert.ok(bothRunning > visible);
  assert.equal(count(), 2);
  const visibleRequests = async () => (await f.turns.state(f.reference("session:parent"))).requests
    .filter(row => row.status === "running").map(row => row.question).sort();
  assert.deepEqual(await visibleRequests(), ["first", "second"]);
  f.seedRequest(first.request_id, {status: "completed"});
  assert.deepEqual(await visibleRequests(), ["second"]);
  assert.ok(ownerRevision() > bothRunning);
  assert.equal(count(), 1);
  assert.equal(f.store.getSession(f.source.sessionId).hasRunningRequestShadow, true);
  f.seedRequest(second.request_id, {status: "failed"});
  assert.equal(count(), 0);
  assert.ok(ownerRevision() > visible);
  assert.equal(f.store.getSession(f.source.sessionId).hasRunningRequestShadow, false);
});

test("independent request Sessions answer concurrently without locking the main Session", async t => {
  for (const provider of ["codex-app-server","claude-sdk","openclacky"]) await t.test(provider, async t => {
    const f=await requestFixture(t,provider);
    const entered=Promise.withResolvers(),firstGate=Promise.withResolvers();
    f.setPlanner(async input=>{
      const payload=JSON.parse(input.prompt);
      assert.ok(payload.requestContext.conversation.instructions);
      if(payload.message==="first") { entered.resolve(); await firstGate.promise; }
      return {text:JSON.stringify({kind:"discussion",reply:`answer ${payload.message}`,items:[]})};
    });
    const first=await f.admit("first");
    const flight=f.requests.running.get(first.request_id);
    try {
      // Admission can return before the asynchronous worker starts the planner.
      await Promise.race([entered.promise,flight]);
      const second=await f.admit("second");
      await f.requests.running.get(second.request_id);
      assert.equal((await f.requests.get(first.request_id)).status,"running");
      assert.equal(f.store.getSession(f.source.sessionId).hasRunningRequestShadow,true);
      assert.equal((await f.requests.get(second.request_id)).status,"completed");
      const detail = await f.turns.state(f.reference("session:parent"));
      const running = detail.requests.filter(row => row.status === "running");
      assert.deepEqual(running.map(row => row.requestId), [first.request_id]);
      assert.ok(running[0].shadowSessionId);
      assert.equal(running[0].shadowSessionId, (await f.requests.get(first.request_id)).shadow_session_id);
      assert.equal(f.store.getWorkerSession(f.parent.id).legacy_session_id,f.source.sessionId);
      assert.equal(f.store.listUnsettledSessionTurns(f.source.sessionId).length,0);
      await f.drainEffects();
      assert.equal((await f.requests.get(second.request_id)).context_json,null);
    } finally {
      firstGate.resolve();
      await flight;
    }
    await f.drainEffects();
    assert.equal((await f.requests.get(first.request_id)).status,"completed");
    assert.equal(f.store.getSession(f.source.sessionId).hasRunningRequestShadow,false);
    assert.equal(f.events.filter(e=>e.type==="SessionCoordinationCompleted" && e.scope?.sessionId===f.source.sessionId).length,2);
  });
});

test("request identity deduplicates admission and cancellation is scoped to one request", async t => {
  const f = await requestFixture(t);
  const entered = new Set();
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.setPlanner(async input => {
    const message = JSON.parse(input.prompt).message;
    entered.add(message);
    if (entered.has("one") && entered.has("two")) ready.resolve();
    await Promise.race([release.promise, new Promise((_, reject) => {
      const abort = () => reject(Object.assign(new Error("stopped"), {code:"ABORTED"}));
      if (input.signal.aborted) abort();
      else input.signal.addEventListener("abort", abort, {once:true});
    })]);
    return {text:JSON.stringify({kind:"discussion",reply:"done",items:[]})};
  });
  let timeout;
  try {
    const one = await f.admit("one"), two = await f.admit("two");
    assert.equal((await f.admit("one")).request_id, one.request_id);
    await Promise.race([ready.promise, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("Both planners must start")), 10000);
    })]);
    await assert.rejects(f.requests.cancel("logical:unrelated", one.request_id), {code:"REQUEST_NOT_FOUND"});
    await f.requests.cancel("session:parent", one.request_id);
    await f.drainEffects();
    assert.equal((await f.requests.get(one.request_id)).status, "cancelled");
    assert.equal((await f.requests.get(two.request_id)).status, "running");
  } finally {
    clearTimeout(timeout);
    release.resolve();
    await Promise.allSettled([...f.requests.running.values()]);
    await f.drainEffects();
  }
});

test("request dependency releases execution and resumes only after the referenced result", async t => {
  const f=await requestFixture(t); let release;
  const gate=new Promise(resolve=>{release=resolve;}); let firstId;
  f.setPlanner(async input=>{
    const payload=JSON.parse(input.prompt);
    if(payload.message==="first"){await gate;return {text:JSON.stringify({kind:"discussion",reply:"base result",items:[]})};}
    const dependency=payload.requestContext.dependency;
    return {text:JSON.stringify({kind:"discussion",reply:dependency?.status==="completed"?"derived result":"",
      items:[],requestRelation:{kind:"depends_on",requestId:firstId}})};
  });
  const first=(await f.admit("first")); firstId=first.request_id;
  let second;
  try {
    second=await f.admit("second");
    await f.requests.running.get(second.request_id);
    assert.equal((await f.requests.get(second.request_id)).status,"waiting");
  } finally {
    release();
    await f.requests.running.get(first.request_id);
  }
  await f.pumpRequests();
  await f.requests.running.get(second.request_id);
  assert.equal((await f.requests.get(second.request_id)).status,"completed");
  await f.drainEffects();
});

test("request recovery reconciles a published reply without replaying execution", async t => {
  const f=await requestFixture(t);
  const request=(await f.admit("recover reply"));
  await f.requests.running.get(request.request_id);
  await f.drainEffects();
  (await f.seedRequest(request.request_id,{status:"running",phase:"admitting"}));
  let executions=0;
  f.setPlanner(async()=>{executions++;throw new Error("must not replay");});
  (await f.requests.recover());
  await f.drainEffects();
  assert.equal((await f.requests.get(request.request_id)).status,"completed");
  assert.equal(executions,0);
});

test("request recovery does not replay an uncertain dispatch", async t => {
  const f=await requestFixture(t);
  const request=(await f.admit("uncertain"));
  await f.requests.running.get(request.request_id);
  await f.drainEffects();
  (await f.seedRequest(request.request_id,{status:"running",phase:"admitting",response_item_id:null}));
  (await f.requests.recover());
  assert.equal((await f.requests.get(request.request_id)).error_code,"REQUEST_OUTCOME_UNCERTAIN");
  await assert.rejects((f.requests.retry("session:parent",request.request_id)),{code:"REQUEST_OUTCOME_UNCERTAIN"});
});

test("request preview and final answer share identity and temporary context is purged", async t => {
  const f=await requestFixture(t);
  f.setPlanner(async input=>{
    input.onText?.('{"kind":"discussion","reply":"partial');
    return {text:JSON.stringify({kind:"discussion",reply:"partial complete",items:[]})};
  });
  const request=(await f.admit("preview"));
  await f.requests.running.get(request.request_id);
  await f.drainEffects();
  const rows=f.store.selectAll("SELECT id,text FROM session_items WHERE session_id=? AND id=?",[f.source.sessionId,`${request.request_id}:reply`]);
  assert.equal(rows.length,1);assert.equal(rows[0].text,"partial complete");
  assert.equal((await f.requests.get(request.request_id)).message_json,null);
  assert.equal((await f.requests.get(request.request_id)).context_json,null);
});

test("request dispatch remains owned by the interactive Session after the temporary executor is reclaimed", async t => {
  const f=await requestFixture(t);
  f.setPlanner(async()=>({text:JSON.stringify({kind:"dispatch",reply:"已派发",items:[{action:"create",workerSessionId:null,title:"Request_child",text:"Execute isolated instruction",agentId:f.role.agentId}]})}));
  const request=(await f.admit("implement"));
  await f.requests.running.get(request.request_id);
  await f.drainEffects();
  const row=(await f.requests.get(request.request_id));
  assert.equal(row.status,"completed",row.error_message);
  const dispatch=f.store.selectOne("SELECT * FROM session_coordination_dispatches WHERE executor_session_id=?",[row.shadow_session_id]);
  assert.ok(dispatch);assert.equal(dispatch.source_session_id,"session:parent");
  assert.equal(JSON.parse(row.dispatch_json)[0].dispatchId,dispatch.dispatch_id);
  assert.equal(f.store.getWorkerSession(f.parent.id).legacy_session_id,f.source.sessionId);
});

test("real Session composition binds request and summary delegates with ordinary Session tool readiness", async t => {
  for (const provider of ["codex-app-server", "claude-sdk", "openclacky"]) await t.test(provider, async t => {
    const f = await requestFixture(t, provider);
    const shadows = new ShadowSessionService({ store: projectWorkspaceTestStore(f.store), createSession: f.application.createSession.bind(f.application) });
    const summary = await shadows.ensure("session:parent");
    const reference = f.reference(summary.shadow_session_id);
    assert.equal(f.store.assertLogicalProjectSessionBinding(summary.shadow_session_id).workerSessionId, f.parent.id);
    const ready = await f.application.ensureActiveBindingToolsReady(summary.shadow_session_id);
    assert.equal(ready.reference.bindingId, reference.bindingId);
    assert.equal(ready.providerSession.id, reference.sessionId);
    const projection = createSessionToolBindingProjection({ store: f.store });
    assert.equal(projection.resolveToolHostBinding(reference.logicalSessionId, reference.bindingId).taskSessionAuthorization, "summary-shadow");
    assert.equal(f.store.getWorkerSession(f.parent.id).legacy_session_id, f.source.sessionId);
    await f.application.deleteSession(reference.logicalSessionId);
    const replacement = await shadows.ensure("session:parent");
    assert.notEqual(replacement.shadow_session_id, summary.shadow_session_id);
    const replacementReady = await f.application.ensureActiveBindingToolsReady(replacement.shadow_session_id);
    assert.equal(replacementReady.reference.logicalSessionId, replacement.shadow_session_id);
    assert.equal(f.store.getWorkerSession(f.parent.id).legacy_session_id, f.source.sessionId);
    f.store.db.run("UPDATE sessions SET archived=1 WHERE id=?", [replacementReady.providerSession.id]);
    const unarchived = await shadows.ensure("session:parent");
    assert.notEqual(unarchived.shadow_session_id, replacement.shadow_session_id);
    assert.equal((await f.application.ensureActiveBindingToolsReady(unarchived.shadow_session_id)).reference.logicalSessionId, unarchived.shadow_session_id);
    assert.throws(() => coordinationCreationPolicy(f.store, { source: "coordination-request", requestId: "forged",
      shadowOwnerSessionId: "session:parent", actorId: f.role.agentId, workerSessionId: f.parent.id, projectId: f.project.id }),
      { code: "COORDINATION_RESERVATION_INVALID" });
    invalidateParentBinding(f);
    (await assert.rejects(async () => (await shadows.assertDelegate(unarchived.shadow_session_id)), { code: "SHADOW_OWNER_UNAVAILABLE" }));
    assert.throws(() => coordinationExecutionPolicy(f.store, unarchived.shadow_session_id), { code: "COORDINATION_DELEGATION_UNAVAILABLE" });
  });
});

test("old queued user inputs migrate once while mailbox and running work remain with their owners", async t => {
  const f = await requestFixture(t), forgotten = [];

  const add = (id, type, status = "queued") => {
    f.store.enqueueAgentTask({ operationId: id, sessionId: f.source.sessionId, agentId: f.role.agentId,
      kind: "user", priority: 50, text: id, source: { type, messageId: id } });
    if (status !== "queued") f.store.updateAgentTask(id, { status });
  };
  add("queued-desktop", "desktop"); add("queued-mobile", "remote-client");
  add("mailbox", "mailbox_event"); add("running", "desktop", "running");
  (await f.requests.migrateQueued("session:parent")); (await f.requests.migrateQueued("session:parent"));
  await Promise.all([...f.requests.running.values()]);
  await f.drainEffects();
  await drainCoordinationTestEffects(projectWorkspaceTestStore(f.store),{"queue.forget":input=>forgotten.push(input)});
  assert.deepEqual(forgotten.map(item=>item.operationId).sort(),["queued-desktop","queued-mobile"]);
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM coordination_requests").n, 2);
  assert.equal(f.store.getAgentTask("queued-desktop").status, "completed");
  assert.equal(f.store.getAgentTask("mailbox").status, "queued");
  assert.equal(f.store.getAgentTask("running").status, "running");
});

test("cancelling creation reclaims a late Provider Session without planning or dispatch", async t => {
  const f = await requestFixture(t);
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
  const invoke = f.registry.invoke;
  f.registry.invoke = async (...args) => { if (args[1] === C.SESSION_CREATE) { entered(); await gate; } return invoke(...args); };
  f.setPlanner(() => assert.fail("cancelled preparation must not plan"));
  const request = (await f.admit("cancel during create"));
  await started;
  await f.requests.cancel("session:parent", request.request_id);
  const pending=f.requests.running.get(request.request_id);
  release(); await assert.rejects(pending,{code:"COORDINATION_RESERVATION_INVALID"});
  await f.drainEffects();
  const row = (await f.requests.get(request.request_id));
  assert.equal(row.status, "cancelled"); assert.equal(row.context_json, null);
  assert.equal(row.message_json, null); assert.equal(f.deleted.length, 1);
  assert.equal(f.store.getWorkerSession(f.parent.id).legacy_session_id, f.source.sessionId);
});

test("request history crosses page boundaries, preserves instructions and excludes later user inputs", async t => {
  const f = await requestFixture(t);
  for (let n = 0; n < 45; n++) f.store.upsertTimelineItemProjection(f.source.sessionId, {
    id: `history:${n}`, turnId: `turn:${n}`, type: "userMessage", text: `past ${n}`, status: "completed",
    createdAt: new Date(Date.now() - 100000 + n * 1000).toISOString() });
  let payload;
  f.setPlanner(async input => { payload = JSON.parse(input.prompt); return { text: JSON.stringify({ kind: "discussion", reply: "answer", items: [] }) }; });
  const row = (await f.admit("current"));
  f.store.upsertTimelineItemProjection(f.source.sessionId, { id: "future", turnId: "future", type: "userMessage",
    text: "later unrelated input", createdAt: "2099-01-01T00:00:00.000Z" });
  await f.requests.running.get(row.request_id);
  await f.drainEffects();
  assert.equal((await f.requests.get(row.request_id)).status, "completed");
  assert.equal(payload.requestContext.conversation.messages.length, 45);
  assert.equal(payload.requestContext.conversation.messages[0].text, "past 0");
  assert.equal(payload.requestContext.conversation.instructions, "existing canonical context");
  assert.ok(!JSON.stringify(payload.requestContext.conversation).includes("later unrelated input"));
});

test("older unfinished requests remain visible after many completed inputs and mode changes", async t => {
  const f = await requestFixture(t);
  f.pauseEffects();
  const active = (await f.admit("old active"));
  for (let n = 0; n < 30; n++) { const row = (await f.admit(`done ${n}`)); (await f.requests.finish(row.request_id, "completed")); }
  const indexed = (await f.requests.index("session:parent", null, { activeOnly: true }));
  assert.deepEqual(indexed.map(row => row.requestId), [active.request_id]);
  f.store.upsertSessionTurn({ sessionId: f.source.sessionId, bindingId: f.reference("session:parent").bindingId,
    turnId: "native:running", routingVersion: f.reference("session:parent").routingVersion, executionStatus: "running", startedAt: new Date().toISOString() });
  assert.equal((await f.turns.state(f.reference("session:parent"))).requests[0].requestId, active.request_id);
  (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: false }));
  assert.equal((await f.turns.state(f.reference("session:parent"))).requests[0].requestId, active.request_id);
});

test("a supplement preserves relation without forcing a dependency or fixed target", async t => {
  const f = await requestFixture(t);
  f.pauseEffects();
  const target = (await f.admit("target")), extra = (await f.admit("supplement"));
  const {dispatches}=await f.coordinator.acceptDispatch(f.source,{items:[f.item("supplement-target")]});
  f.seedRequest(target.request_id,{dispatch_json:JSON.stringify(dispatches)});
  assert.equal((await f.requests.relate(extra.request_id, "supplement", target.request_id)).waiting, false);
  assert.equal((await f.requests.get(extra.request_id)).dependency_id,null);
  (await f.requests.finish(target.request_id, "completed"));
  assert.equal((await f.requests.get(extra.request_id)).status, "accepted");
  await f.coordinator.runDispatch(dispatches[0].dispatchId);
  const binding=await f.coordinator.get(dispatches[0].dispatchId);
  assert.ok(binding.target_worker_session_id);
  (await f.requests.wakeDependents(target.request_id));
  assert.equal((await f.requests.get(extra.request_id)).status, "accepted");
  assert.equal((await f.requests.dependency(target.request_id)).dispatches[0].workerSessionId, binding.target_worker_session_id);
});

test("retry immediately restores the original delivery state and preserves input identity", async t => {
  const f = await requestFixture(t);
  f.setPlanner(() => { throw Object.assign(new Error("temporary transport failure"), { code: "TEST_TRANSPORT" }); });
  const row = (await f.admit("retry input"));
  await f.requests.running.get(row.request_id); await f.drainEffects();
  assert.equal((await f.requests.get(row.request_id)).status, "failed");
  (await f.seedRequest(row.request_id, { delivery_id: "test-delivery" }));
  f.store.messageDeliveryRepository.insertUserMessageDelivery({sessionId:f.source.sessionId, deliveryId:"test-delivery",messageId:row.message_id,
    binding:f.store.getAgentSessionBinding(f.source.providerBindingId), source:{type:"desktop"},createdAt:new Date().toISOString()});
  f.store.updateMessageDelivery("test-delivery",{status:"failed"});
  f.pauseEffects();
  await f.requests.retry("session:parent", row.request_id);
  assert.equal((await f.requests.get(row.request_id)).status, "accepted");
  assert.equal((await f.requests.get(row.request_id)).message_id, row.message_id);
  assert.equal(f.store.getMessageDelivery("test-delivery").status, "processing");
  assert.ok(f.events.some(event => event.type === "MessageDeliveryChanged"));
});

test("a delegated request uses ordinary Session dispatch on each Provider without a background planner", async t => {
  for (const provider of ["codex-app-server","claude-sdk","openclacky"]) await t.test(provider, async t => {
    const f = await requestFixture(t,provider);
    f.pauseEffects();
    f.registry.get = () => ({descriptor:{metadata:{}}});
    const invoke = f.registry.invoke;
    f.registry.invoke = async (id, capability, ...args) => {
      if (capability !== C.CONVERSATION_SEND) return invoke(id,capability,...args);
      assert.equal(id,provider);
      assert.match(args[1].text,/ordinary tools/);
      return {delivery:"accepted",turnId:"native-only"};
    };
    f.requests.nativeSession = f.application;
    f.application.coordinationTurns = f.turns;
    const row = await f.admit("ordinary tools");
    await f.requests.executeRequestEffect({requestId:row.request_id});
    assert.equal((await f.requests.get(row.request_id)).phase,"native_turn");
    assert.equal(f.created.length,1);
  });
});

test("live Codex independent requests use restricted startup and return to the main timeline", {
  skip: process.env.CORPTIE_LIVE_COORDINATION_SMOKE !== "1", timeout: 180000
}, async t => {
  // Explicit opt-in: only synthetic fixture context, an empty temporary cwd,
  // no project files or native tools. Use the environment-owned Provider home.
  const runtime = new CodexProviderRuntime({ env: () => process.env, command: process.env.CORPTIE_LIVE_CODEX_BINARY ?? "codex" });
  t.after(() => runtime.close());
  const f = await requestFixture(t, "codex-app-server", runtime);
  const directory = await mkdtemp(join(tmpdir(), "corptie-live-shadow-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  f.store.upsertSession({ ...f.store.getSession(f.source.sessionId), external: { cwd: directory } });
  const background = new BackgroundAgentService({ registry: f.registry });
  t.after(() => background.close());
  let release; const gate = new Promise(resolve => { release = resolve; });
  f.setPlanner(async input => {
    if (JSON.parse(input.prompt).message.includes("FIRST")) await gate;
    return background.run(input);
  });
  const started = Date.now();
  const first = (await f.admit("Discussion only. Reply FIRST. Do not create or change any task.")),
    second = (await f.admit("Discussion only. Reply SECOND. Do not create or change any task."));
  try {
    await f.requests.running.get(second.request_id);
    assert.equal((await f.requests.get(second.request_id)).status, "completed", (await f.requests.get(second.request_id)).error_message);
    assert.equal(f.store.listUnsettledSessionTurns(f.source.sessionId).length, 0);
    release(); await f.requests.running.get(first.request_id);
    assert.equal((await f.requests.get(first.request_id)).status, "completed", (await f.requests.get(first.request_id)).error_message);
    await f.drainEffects();
    assert.equal(f.store.getWorkerSession(f.parent.id).legacy_session_id, f.source.sessionId);
    assert.equal(f.deleted.length, 2);
    console.info("[live-coordination-evidence]", JSON.stringify({ elapsedMs: Date.now() - started,
      requests: (await Promise.all([first.request_id, second.request_id].map(async id => ({ id, status: (await f.requests.get(id)).status,
        replyId: (await f.requests.get(id)).response_item_id, cleanupError: (await f.requests.get(id)).cleanup_error })))) }));
  } finally { release(); await Promise.all([...f.requests.running.values()]); await f.drainEffects(); }
});

test("request and summary shadows use their own runtime and leave the parent binding intact", async t => {
  const f = await requestFixture(t, "claude-sdk");
  const selection = { providerId: "codex-app-server", model: "shadow-model", reasoningLevel: "high", serviceTier: "priority" };
  await f.store.updateSettings({ newSessionDefaults: { taskCreation: { providerId: "claude-sdk", scenes: { shadow: selection } } } });
  f.pauseEffects();
  const request = await f.admit("use the shadow runtime");
  assert.deepEqual(JSON.parse(request.config_json), selection);
  const creation = await f.requests.prepareSessionCreation(request.request_id);
  assert.equal(creation.providerId, selection.providerId);
  assert.equal(creation.input.serviceTier, "priority");
  const calls = [];
  const shadow = new ShadowSessionService({ store: projectWorkspaceTestStore(f.store),
    createSession: async (providerId, input) => {
      calls.push({ providerId, model: input.model, reasoningLevel: input.reasoningLevel, serviceTier: input.serviceTier });
      return f.store.getSession(f.open("test-summary", f.parent.id, { deferWorkerSessionProjection: true, status: "idle" }).sessionId);
    } });
  await shadow.ensure("session:parent");
  assert.deepEqual(calls, [selection]);
  assert.equal(f.store.getLogicalSession("session:parent").activeBinding.providerId, "claude-sdk");
});

async function recoveryFixture(t, provider = "codex-app-server", durable = false) {
  const f = await fixture(t, provider, durable);
  f.store.db.run("UPDATE logical_sessions SET legacy_session_id=?,coordination_enabled=1 WHERE session_kind='worker' AND logical_session_id=?", [f.source.sessionId, f.parent.id]);
  f.store.db.run("UPDATE sessions SET status='idle' WHERE id=?", [f.source.sessionId]);
  let created = 0;
  const shadow = new ShadowSessionService({ store: projectWorkspaceTestStore(f.store),
    createSession: async () => f.store.getSession(f.open(`recovery_${++created}`, f.parent.id, { deferWorkerSessionProjection: true, status: "idle" }).sessionId),
    deleteSession: async id => f.store.deleteSession(id) });
  f.coordinator.shadow = shadow;
  const original = await shadow.ensure("session:parent");
  const remove = async () => {
    const id = f.store.getLogicalSession((await shadow.forMain("session:parent")).shadow_session_id).legacySessionId;
    f.store.deleteSession(id); f.store.deleteLogicalSessionByLegacySessionId(id);
  };
  const finish = async (key, policy = {}) => {
    const receipt = (await f.coordinator.acceptDispatch(f.source, { items: [{ ...f.item(key), ...policy }] }));
    const id = receipt.dispatches[0].dispatchId;
    await f.coordinator.runDispatch(id);
    const operation = f.store.updateAgentTask((await f.coordinator.get(id)).operation_id, { status: "completed", targetTurnId: `turn:${key}` });
    f.store.upsertTimelineItemProjection(operation.sessionId, { id: `final:${key}`, turnId: operation.targetTurnId,
      type: "agentMessage", text: `Result ${key}`, status: "completed", createdAt: new Date().toISOString() });
    (await f.coordinator.onRuntimeEvent("AgentWorkCompleted", { task: operation }));
    return id;
  };
  return { ...f, shadow, original, remove, finish, creations: () => created };
}

for (const provider of ["codex-app-server", "claude-sdk"]) test(`deleted summary is rebuilt once and keeps the main binding (${provider})`, async t => {
  const f = await recoveryFixture(t, provider), mainBinding = f.store.getLogicalSession("session:parent").activeBinding.bindingId;
  (await f.remove());
  assert.equal((await f.shadow.summary("session:parent")).status, "failed");
  const rows = await Promise.all(Array.from({ length: 10 }, async () => (await f.shadow.ensure("session:parent"))));
  assert.equal(f.creations(), 2);
  assert.equal(new Set(rows.map(row => row.shadow_session_id)).size, 1);
  assert.notEqual(rows[0].shadow_session_id, f.original.shadow_session_id);
  assert.equal(f.store.getLogicalSession("session:parent").activeBinding.bindingId, mainBinding);
  assert.equal(f.store.getWorkerSession(f.parent.id).legacy_session_id, f.source.sessionId);
  assert.equal((await f.shadow.summary("session:parent")).status, "idle");
});

test("normal mode restores a deleted shadow and delivers the stored result without another child run", async t => {
  const f = await recoveryFixture(t);
  (await f.remove()); (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: false }));
  const id = await f.finish("ordinary_after_shadow");
  await f.shadow.requestRecovery("session:parent");
  (await f.coordinator.flushReports());
  const messageId = (await f.coordinator.get(id)).report_message_id;
  assert.ok(messageId);
  const row = (await f.mailbox.raw((await f.shadow.forMain("session:parent")).shadow_session_id, messageId));
  assert.equal(JSON.parse(row.authorization_json).purpose, "shadow_report");
  assert.equal((await f.shadow.summary("session:parent")).status, "idle");
  (await f.coordinator.recover()); await nextTick(); (await f.coordinator.flushReports());
  assert.equal((await f.coordinator.get(id)).report_message_id, messageId);
  assert.equal(f.creations(), 2); assert.equal(f.starts.length, 1);
  assert.equal(f.store.selectOne("SELECT count(*) AS n FROM session_mailbox_messages WHERE recipient_session_id='session:parent'").n, 0);
});

test("shared mail remains valid only while at least one result under the same owner is current",async t=>{
  const f=await recoveryFixture(t);
  const ids=[await f.finish("sibling_one"),await f.finish("sibling_two")];
  await f.coordinator.flushReports();
  const id=(await f.coordinator.get(ids[0])).report_message_id;
  assert.equal((await f.coordinator.get(ids[1])).report_message_id,id);
  const mail=await f.mailbox.raw(f.original.shadow_session_id,id);
  const auth=JSON.parse(mail.authorization_json);
  await f.coordinator.update(auth.coordinationDispatchId,{status:"running"});
  await f.coordinator.validateMailbox(mail,auth);
  await f.coordinator.update(ids.find(value=>value!==auth.coordinationDispatchId),{status:"running"});
  await assert.rejects(()=>f.coordinator.validateMailbox(mail,auth),{code:"COORDINATION_REPORT_SCOPE_INVALID"});
});

test("pending shared result mailbox moves once after shadow deletion and keeps every receipt", async t => {
  const f = await recoveryFixture(t);
  const ids = [await f.finish("move_one"), await f.finish("move_two")];
  (await f.coordinator.flushReports());
  const messages = (await Promise.all(ids.map(async id => (await f.coordinator.get(id)).report_message_id)));
  assert.equal(messages[0], messages[1]);
  const originalOp = (await f.mailbox.raw(f.original.shadow_session_id, messages[0])).operation_id;
  (await f.remove()); await f.shadow.ensure("session:parent");
  (await f.shadow.recover(f.mailbox, "session:parent"));
  const recipient = (await f.shadow.forMain("session:parent")).shadow_session_id;
  const moved = (await f.mailbox.raw(recipient, messages[0]));
  assert.equal(moved.operation_id, originalOp);
  assert.equal(f.store.getAgentTask(originalOp).status, "queued");
  assert.equal(f.store.getAgentTask(originalOp).sessionId, f.store.getLogicalSession(recipient).legacySessionId);
  assert.equal(f.store.selectOne("SELECT count(*) AS n FROM coordination_result_receipts WHERE mailbox_message_id=?", [messages[0]]).n, 2);
  (await f.coordinator.recover()); await nextTick(); (await f.coordinator.flushReports());
  assert.deepEqual((await Promise.all(ids.map(async id => (await f.coordinator.get(id)).report_message_id))), messages);
  assert.equal(f.starts.length, 2);
});

test("mode changes move only unstarted result messages and preserve their identity", async t => {
  const f = await recoveryFixture(t), id = await f.finish("switch_route");
  (await f.coordinator.flushReports());
  const messageId = (await f.coordinator.get(id)).report_message_id;
  (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: false }));
  (await f.coordinator.handleModeChanged(f.parent.id));
  assert.equal(JSON.parse((await f.mailbox.raw(f.original.shadow_session_id, messageId)).authorization_json).purpose, "shadow_report");
  (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: true }));
  (await f.coordinator.handleModeChanged(f.parent.id));
  const moved = (await f.mailbox.raw(f.original.shadow_session_id, messageId));
  assert.equal(JSON.parse(moved.authorization_json).purpose, "shadow_report");
  f.store.updateAgentTask(moved.operation_id, { status: "running", startedAt: new Date().toISOString(), targetTurnId: "review:already-started" });
  (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: false }));
  (await f.coordinator.handleModeChanged(f.parent.id));
  assert.equal((await f.mailbox.raw(f.original.shadow_session_id, messageId)).operation_id, moved.operation_id);
  assert.equal(f.creations(), 1);
});

test("an acceptance-unknown or user-cancelled mailbox operation is never retargeted", async t => {
  const f = await recoveryFixture(t);
  const messages = [];
  for (const state of ["unknown", "user_cancelled"]) {
    const message = (await f.mailbox.receiveEvent({ recipientSessionId: f.original.shadow_session_id,
      sourceType: "background", sourceId: state, body: state, intent: "response_required", idempotencyKey: state,
      authorization: { ownerLogicalSessionId: f.original.shadow_session_id, sourceId: state, purpose: "shadow_request" } }));
    const row = (await f.mailbox.raw(f.original.shadow_session_id, message.messageId)), op = f.store.getAgentTask(row.operation_id);
    f.store.updateAgentTask(op.operationId, state === "unknown"
      ? { source: { ...op.source, mailboxDispatchAttempted: true } }
      : { status: "cancelled", cancellation: { actor: "user", reason: "USER_STOP" } });
    assert.equal((await f.mailbox.retargetUnstarted(message.messageId, "session:parent", { purpose: "shadow_request" })), false);
    messages.push(message.messageId);
  }
  (await f.remove());
  for (const id of messages) assert.equal((await f.mailbox.retargetUnstarted(id, "session:parent", { purpose: "shadow_request" })), false);
});

test("turning mode off during summary creation keeps its child-management executor", async t => {
  const f = await recoveryFixture(t); (await f.remove());
  let release; const gate = new Promise(resolve => { release = resolve; });
  const create = f.shadow.createSession;
  f.shadow.createSession = async (...args) => { await gate; return create(...args); };
  const flight = f.shadow.ensure("session:parent");
  (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: false })); release();
  await flight;
  assert.equal((await f.shadow.resolveRecipient("session:parent")).sessionId, "logical:recovery_2");
  assert.equal(f.store.selectOne("SELECT deleted_at FROM sessions WHERE id='logical:recovery_2'").deleted_at, null);
  assert.equal((await f.shadow.forMain("session:parent")).shadow_session_id, "logical:recovery_2");
});

test("old report decisions are answered through the new executor without changing report authorship", async t => {
  const f = await recoveryFixture(t);
  const report = (await f.shadow.publish({ shadowId: f.original.shadow_session_id, turnId: "question", revision: 0,
    body: "需要选择", decision: { question: "选择A还是B" } }));
  (await f.remove());
  const response = await f.shadow.answer("session:parent", report.report_id, "A", "user-answer", f.mailbox);
  await f.shadow.ensure("session:parent");
  await f.shadow.reconcileMailbox(f.mailbox,"session:parent");
  const newId = (await f.shadow.forMain("session:parent")).shadow_session_id;
  assert.notEqual(newId, f.original.shadow_session_id);
  const row = (await f.mailbox.raw(newId, response.messageId));
  (await f.shadow.validateDecision(row, JSON.parse(row.authorization_json)));
  const saved = f.store.selectOne("SELECT * FROM coordination_shadow_reports WHERE report_id=?", [report.report_id]);
  assert.equal(saved.shadow_session_id, f.original.shadow_session_id);
  const repeated = await f.shadow.answer("session:parent", report.report_id, "A", "user-answer", f.mailbox);
  assert.equal(repeated.messageId, response.messageId);
});

test("a stored shadow request is moved after deletion instead of being mistaken for already handled", async t => {
  const f = await recoveryFixture(t);
  const admitted = (await f.shadow.admit("session:parent", "cleanup-request", "处理已授权交付", {}, f.mailbox));
  await nextTick();
  const initial = f.store.selectOne("SELECT * FROM coordination_shadow_requests WHERE request_id=?", [admitted.requestId]);
  assert.ok(initial.mailbox_message_id);
  (await f.remove()); await f.shadow.ensure("session:parent");
  await f.shadow.deliverRequest(initial.request_id, f.mailbox);
  const row = (await f.mailbox.raw((await f.shadow.forMain("session:parent")).shadow_session_id, initial.mailbox_message_id));
  (await f.shadow.validateRequest(row, JSON.parse(row.authorization_json)));
  assert.equal(f.store.selectOne("SELECT count(*) AS n FROM session_mailbox_messages WHERE source_id=?", [initial.request_id]).n, 1);
});

test("child Channels recover historical shadows in ordinary mode and wait durably during rebuild", async t => {
  const f = await recoveryFixture(t), child = f.child("Channel_recovery");
  f.open("channel_recovery", child.id);
  const envelope = { message: { recipientSessionId: "session:parent", senderSessionId: child.id } };
  (await f.remove()); (await f.projectService.updateWorkerSession(f.parent.id, { coordinationEnabled: false }));
  (await assert.rejects(async () => (await f.shadow.channelRecipient(envelope)), { code: "SHADOW_SESSION_PREPARING" }));
  await f.drainEffects();
  assert.equal((await f.shadow.channelRecipient(envelope)), (await f.shadow.forMain("session:parent")).shadow_session_id);
  assert.equal(envelope.message.recipientSessionId, "session:parent");
});

test("desktop and mobile share the explicit shadow recovery action without changing mode", async t => {
  const f = await recoveryFixture(t); (await f.remove());
  const task = { ...f.store.getWorkerSession(f.parent.id), coordinationExecution: { status: "enforced", reason: "",
    shadow: (await f.shadow.summary("session:parent")) } };
  const document = projectNativeBusinessDocument({ session: f.store.getSession(f.source.sessionId), logicalSessionId: "session:parent", task }, {}, "recovery", { editors: true });
  const card = document.cards.find(card => card.kind === "taskInfo");
  const action = card.actions.find(action => action.operation === "workerSession.shadow.recover");
  assert.ok(action); assert.equal(card.data.coordinationExecution.shadow.status, "failed");
  for (const kind of ["local_user", "paired_device"]) {
    const calls = [];
    const ports = createDetailBusinessActionPorts({ inspector: {
      scope: () => ({ logicalSessionId: "session:parent", task, context: {} }),
      recoverCoordinationShadow: id => calls.push(id)
    } });
    const scope = { sessionId: "session:parent", identity: { kind } };
    assert.equal(ports["workerSession.shadow.recover"].authorize(scope, action.target, task), true);
    ports["workerSession.shadow.recover"].execute(scope, action.target, {});
    assert.deepEqual(calls, ["session:parent"]);
    assert.equal(f.store.getWorkerSession(f.parent.id).coordination_enabled, 1);
    assert.throws(() => ports["workerSession.shadow.recover"].execute(scope, { id: "session:foreign" }, {}), { code: "DETAIL_SCOPE_FORBIDDEN" });
  }
});

test("arrival of a final result automatically restores a deleted summary and never resends child instructions", async t => {
  const f = await recoveryFixture(t); (await f.remove());
  const id = await f.finish("automatic_restore");
  (await f.coordinator.flushReports());
  await f.drainEffects();
  await nextTick();
  const report = (await f.coordinator.get(id)).report_message_id;
  assert.ok(report);
  assert.equal((await f.mailbox.raw((await f.shadow.forMain("session:parent")).shadow_session_id, report)).disposition, "pending");
  assert.equal(f.creations(), 2); assert.equal(f.starts.length, 1);
  (await f.coordinator.flushReports());
  assert.equal((await f.coordinator.get(id)).report_message_id, report);
});

test("a failed summary creation retries on explicit recovery and keeps the stored child result", async t => {
  const f = await recoveryFixture(t); (await f.remove());
  const create = f.shadow.createSession;
  let attempts = 0;
  f.shadow.createSession = async (...args) => {
    attempts++;
    if (attempts === 1) throw Object.assign(new Error("Provider setup incomplete"), { code: "PROVIDER_SETUP_REQUIRED", effectNotStarted:true });
    return create(...args);
  };
  const id = await f.finish("retry_summary");
  (await f.coordinator.flushReports()); await f.drainEffects();
  assert.equal((await f.shadow.summary("session:parent")).status, "failed");
  assert.equal((await f.shadow.summary("session:parent")).canRecover, true);
  const held = await f.coordinator.get(id);
  assert.equal(held.status,"completed");
  assert.ok(f.store.getSessionItem(f.store.getAgentTask(held.operation_id).sessionId,"final:retry_summary"));
  (await f.coordinator.flushReports()); await nextTick();
  assert.equal(attempts, 1);
  await f.shadow.requestRecovery("session:parent", { force: true }); (await f.coordinator.flushReports());
  assert.ok((await f.coordinator.get(id)).report_message_id);
  assert.equal(attempts, 2); assert.equal(f.starts.length, 1);
});

test("transient shadow startup failure uses bounded delayed recovery rather than a parent message", async t => {
  const f = await recoveryFixture(t); (await f.remove());
  f.shadow.recoveryDelaysMs = [5]; t.after(() => f.shadow.dispose());
  const create = f.shadow.createSession; let attempts = 0;
  f.shadow.createSession = async (...args) => {
    if (++attempts === 1) throw Object.assign(new Error("Temporary reset"), { code: "ECONNRESET", effectNotStarted:true });
    return create(...args);
  };
  let recovered; const done = new Promise(resolve => { recovered = resolve; });
  f.shadow.onRecovered = async () => recovered((await f.shadow.forMain("session:parent")));
  await f.shadow.requestRecovery("session:parent");
  const timeout = setTimeout(() => recovered(null), 2000);
  const row = await done; clearTimeout(timeout);
  assert.ok(row?.shadow_session_id); assert.equal(attempts, 2);
  assert.equal(f.store.selectOne("SELECT count(*) AS n FROM session_mailbox_messages WHERE recipient_session_id='session:parent'").n, 0);
});

test("legacy summary dispatch keeps its main owner through replacement before the first report", async t => {
  const f = await recoveryFixture(t);
  const id = await f.finish("legacy_summary");
  f.store.db.run("UPDATE session_coordination_dispatches SET source_session_id=?,report_message_id=NULL WHERE dispatch_id=?", [f.original.shadow_session_id, id]);
  (await f.remove()); await f.shadow.ensure("session:parent");
  assert.equal((await f.coordinator.reportOwner((await f.coordinator.get(id)))), "session:parent");
  (await f.coordinator.flushReports());
  const messageId = (await f.coordinator.get(id)).report_message_id;
  assert.ok(messageId);
  const row = (await f.mailbox.raw((await f.shadow.forMain("session:parent")).shadow_session_id, messageId));
  (await f.coordinator.validateMailbox(row, JSON.parse(row.authorization_json)));
  assert.equal(f.starts.length, 1);
});

test("startup request recovery pages beyond one hundred records and preserves message identity", async t => {
  const f = await recoveryFixture(t);
  const now = new Date().toISOString();
  for (let index = 0; index < 105; index++) f.store.db.run(`INSERT INTO coordination_shadow_requests
    (request_id,main_session_id,source_turn_id,body,source_json,created_at) VALUES(?,?,?,?,?,?)`,
    [`paged:${index}`, "session:parent", `turn:${index}`, "Continue authorized work", "{}", now]);
  await f.shadow.recoverRequests(f.mailbox, "session:parent");
  await f.drainEffects();
  assert.equal(f.store.selectOne("SELECT count(*) AS n FROM coordination_shadow_requests WHERE mailbox_message_id IS NOT NULL").n, 105);
  await f.shadow.recoverRequests(f.mailbox, "session:parent");
  assert.equal(f.store.selectOne("SELECT count(*) AS n FROM session_mailbox_messages WHERE recipient_session_id=?", [f.original.shadow_session_id]).n, 105);
});

test("live Codex summary replacement uses the restricted Session lifecycle", {
  skip: process.env.CORPTIE_LIVE_COORDINATION_SMOKE !== "1", timeout: 120000
}, async t => {
  const runtime = new CodexProviderRuntime({ env: () => process.env, command: process.env.CORPTIE_LIVE_CODEX_BINARY ?? "codex" });
  t.after(() => runtime.close());
  const f = await requestFixture(t, "codex-app-server", runtime);
  const directory = await mkdtemp(join(tmpdir(), "corptie-live-summary-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  f.store.upsertSession({ ...f.store.getSession(f.source.sessionId), external: { cwd: directory } });
  const shadow = new ShadowSessionService({ store: projectWorkspaceTestStore(f.store),
    createSession: f.application.createSession.bind(f.application), deleteSession: f.application.deleteSession.bind(f.application) });
  let latest;
  try {
    const first = await shadow.ensure("session:parent");
    await f.application.deleteSession(first.shadow_session_id);
    const restored = await Promise.all(Array.from({ length: 10 }, async () => (await shadow.ensure("session:parent"))));
    latest = restored[0].shadow_session_id;
    assert.equal(new Set((await restored.map(row => row.shadow_session_id))).size, 1);
    assert.notEqual(latest, first.shadow_session_id);
    assert.equal((await f.application.ensureActiveBindingToolsReady(latest)).reference.logicalSessionId, latest);
    assert.equal(f.created.length, 2);
    assert.equal(f.store.getWorkerSession(f.parent.id).legacy_session_id, f.source.sessionId);
    assert.equal(f.store.listUnsettledSessionTurns(f.source.sessionId).length, 0);
    console.info("[live-summary-recovery-evidence]", JSON.stringify({ created: f.created.length, concurrentRecoveryCalls: 10,
      mainUnsettledTurns: 0, childExecutions: f.starts.length, restored: true }));
  } finally { if (latest) await f.application.deleteSession(latest); }
});

test("parent amendments reach the child mailbox directly and retries reuse the receipt", async t => {
  const f = await recoveryFixture(t);
  const child = f.child("Direct"), meta = f.open("direct", child.id);
  const item = { action: "send", workerSessionId: child.id, text: "Additional requirement", idempotencyKey: "direct-amendment" };
  const send = async () => (await f.coordinator.acceptDispatch(f.source, { items: [item] })).dispatches[0].dispatchId;
  const id = await send();
  await f.coordinator.runDispatch(id);
  const row = await f.coordinator.get(id);
  assert.equal(row.status, "queued");
  assert.equal(f.store.getAgentTask(row.operation_id).sessionId, meta.sessionId);
  assert.equal(f.store.getAgentTask(row.operation_id).text, item.text);
  assert.equal(await send(), id);
});

test("a detached parent cannot bypass the child management route", async t => {
  const f = await recoveryFixture(t), child = f.child("Historical_child");
  f.open("historical_child", child.id);
  const shadowId = (await f.shadow.forMain("session:parent")).shadow_session_id;
  const envelope = { message: { senderSessionId: child.id, recipientSessionId: f.parent.id } };
  assert.equal((await f.shadow.channelRecipient(envelope)), shadowId);
  invalidateParentBinding(f);
  (await assert.rejects(async () => (await f.shadow.channelRecipient(envelope)), { code: "SHADOW_OWNER_UNAVAILABLE" }));
  assert.equal(envelope.message.recipientSessionId, f.parent.id);
});

test("batch summaries update one visible report without starting main work", async t => {
  const f = await recoveryFixture(t);
  const accepted = (await f.coordinator.acceptDispatch(f.source, { items: [f.item("summary-batch")] }));
  await f.coordinator.runDispatch(accepted.dispatches[0].dispatchId);
  const shadowId = (await f.shadow.forMain("session:parent")).shadow_session_id;
  const a = (await f.shadow.publish({ shadowId, turnId: "first", revision: 0, batchId: accepted.batchId, body: "9 tests passed" }));
  const b = (await f.shadow.publish({ shadowId, turnId: "second", revision: 0, batchId: accepted.batchId, body: "9 tests passed; browser verified" }));
  assert.equal(a.report_id, b.report_id);
  assert.equal(f.store.selectOne("SELECT count(*) n FROM coordination_shadow_reports WHERE main_session_id='session:parent'").n, 1);
  assert.match(f.store.getSessionItem(f.source.sessionId, a.report_id).text, /browser verified/);
  assert.equal(f.store.listQueuedAgentTasksForSession(f.source.sessionId, 20).length, 0);
});

test("shadow decisions publish a single summary instead of a duplicate milestone on every Provider", async t => {
  for (const provider of ["codex-app-server", "claude-sdk", "openclacky"]) await t.test(provider, async t => {
    const f = await recoveryFixture(t, provider), dispatchId = await f.finish("single_summary");
    const route = f.store.getLogicalSession((await f.shadow.forMain("session:parent")).shadow_session_id);
    const reference = { sessionId:route.legacySessionId,logicalSessionId:route.logicalSessionId,
      bindingId:route.activeBinding.bindingId,routingVersion:route.routingVersion,providerId:provider };
    const turns = new CoordinationTurnService({store:projectWorkspaceTestStore(f.store),dispatch:f.coordinator,resolveReference:()=>reference,
      registry:{supports:()=>true,get:()=>({descriptor:{metadata:{backgroundExecutionPolicies:["no-tools"]}}})},
      planner:{run:async()=>({text:JSON.stringify({kind:"clarification",reply:"实现已保全，需要选择发布方式。",
        decisionRequest:{category:"business",question:"选择A还是B",topicKey:"release-channel",existingDecisionId:null,
          recommendation:null,impact:null,stepIds:[],allowsText:true,options:[]},items:[]})})}});
    await turns.send(reference,"检查结果",{idempotencyKey:"one-report",source:{type:"mailbox_event",coordinationPurpose:"shadow_report",coordinationDispatchId:dispatchId}});
    assert.equal(f.store.getSessionTurn(reference.sessionId,reference.bindingId,"coordination:one-report").execution_status,"completed");
    const messages = f.store.getItems(f.source.sessionId).filter(item=>item.type==="agentMessage");
    assert.equal(messages.length,1);assert.ok(messages[0].id.startsWith("shadow-report:"));
    assert.equal(messages[0].text,"实现已保全，需要选择发布方式。");
    assert.equal(JSON.parse(messages[0].rawMetadataJSON).coordinationEvent.kind,"summary");
    const questions = f.store.getItems(f.source.sessionId).filter(item=>item.type==="userInput" && item.status==="pending");
    assert.deepEqual(questions.map(item=>item.text),["选择A还是B"]);
  });
});

test("legacy duplicate repair preserves the canonical report, other batches and ordinary messages", async t => {
  const f = await recoveryFixture(t);
  const accepted = (await f.coordinator.acceptDispatch(f.source,{items:[f.item("legacy_duplicates")]}));
  const batchId = accepted.batchId, body = "保全50个文件，尚未验证。";
  (await f.coordinator.progress.milestone(batchId,"blocker:one",body));
  (await f.coordinator.progress.milestone(batchId,"decision:different","另一项独立决定"));
  const duplicate = f.store.selectOne("SELECT id FROM session_items WHERE session_id=? AND text=?",[f.source.sessionId,body]).id;
  const report = (await f.shadow.publish({shadowId:(await f.shadow.forMain("session:parent")).shadow_session_id,
    turnId:"historical-shadow",revision:0,batchId,body}));
  const row = f.store.getSessionItem(f.source.sessionId,report.report_id);
  f.store.upsertTimelineItemProjection(f.source.sessionId,{...row,text:`**后台汇总**\n\n${body}`,
    rawMetadataJSON:JSON.stringify({progressBatchId:batchId,rawMetadataJSON:JSON.stringify({executionMode:"shadow_report",progressBatchId:batchId})})});
  historyItem(f,f.source.sessionId,"ordinary-result",body);
  f.store.upsertTimelineItemProjection(f.source.sessionId,{id:"ordinary-user",type:"userMessage",text:body,status:"completed"});
  const second = (await f.coordinator.acceptDispatch(f.source,{items:[f.item("other_batch")]},{sourceTurnId:"other-batch"}));
  (await f.coordinator.progress.milestone(second.batchId,"blocker:two",body));
  const revision = f.store.sessionTimelineRevision(f.source.sessionId);
  assert.deepEqual(await repairDuplicateCoordinationSummaries(f.store),{removed:1});
  assert.equal(f.store.getSessionItem(f.source.sessionId,duplicate),null);
  const canonical = f.store.getSessionItem(f.source.sessionId,report.report_id);
  assert.equal(canonical.text,body);assert.equal(canonical.coordinationEvent.kind,"summary");
  assert.ok(f.store.getSessionItem(f.source.sessionId,"ordinary-result"));assert.ok(f.store.getSessionItem(f.source.sessionId,"ordinary-user"));
  assert.equal(f.store.selectOne("SELECT count(*) n FROM session_items WHERE session_id=? AND id GLOB 'coordination-summary:*'",[f.source.sessionId]).n,2);
  assert.ok(f.store.sessionTimelineChangesAfter(f.source.sessionId,revision).changes.some(change=>change.itemId===duplicate&&change.operation==="delete"));
  assert.deepEqual(await repairDuplicateCoordinationSummaries(f.store),{removed:0});
});

test("automation ownership follows summary recovery and never claims unrelated parent jobs", async t => {
  const f = await recoveryFixture(t), shadowId = (await f.shadow.forMain("session:parent")).shadow_session_id;
  assert.equal((await f.shadow.captureAutomationOwner("session:parent", { type: "session", id: "session:parent" })), null);
  assert.deepEqual((await f.shadow.captureAutomationOwner(shadowId, { type: "session", id: shadowId })), { childManagementMainSessionId: "session:parent" });
  assert.equal((await f.shadow.captureAutomationOwner(shadowId, { type: "user" })), null);
  const automation = { logicalSessionId: shadowId, policySpec: { childManagementMainSessionId: "session:parent" } };
  (await f.remove()); await f.shadow.ensure("session:parent");
  assert.equal((await f.shadow.automationOwner(automation)), "session:parent");
  assert.notEqual((await f.shadow.resolveRecipient("session:parent")).sessionId, shadowId);
});

test("manual adoption cannot execute a child Channel on its original main recipient", async t => {
  const f = await recoveryFixture(t), child = f.child("Adoption_boundary");
  f.open("adoption_child", child.id);
  const channels = new SessionChannelService({ store: f.store, collaborationCore: f.core });
  const recipient = await f.shadow.channelRecipient({message:{senderSessionId:child.id,recipientSessionId:"session:parent"}});
  channels.resolveDelegatedRecipient = () => recipient;
  const sent = legacyUpwardMessage(channels, { requestingSessionId: child.id, recipientSessionId: "session:parent",
    body: "Independent result", deliveryIntent: "action_required", idempotencyKey: "adoption-boundary" });
  const mailbox = new SessionMailboxService({ store: f.store, channelService: channels });
  (await assert.rejects(async () => (await mailbox.validate({ recipient_session_id: "session:parent", channel_delivery_id: sent.delivery.deliveryId })), { code: "SHADOW_HANDOFF_PENDING" }));
  const target = (await f.shadow.forMain("session:parent")).shadow_session_id;
  assert.equal((await mailbox.validate({ recipient_session_id: target, channel_delivery_id: sent.delivery.deliveryId })).sessionId, target);
});

test("parent sends multiple amendments without replacing their original request executor", async t => {
  const f = await recoveryFixture(t);
  const children = [f.child("Amendment_A"), f.child("Amendment_B")];
  children.forEach((child, index) => f.open(`batch_amendment_${index}`, child.id));
  const items = children.map((child, index) => ({ action: "send", workerSessionId: child.id, text: `original ${index}`, idempotencyKey: `batch:original:${index}` }));
  const receipt = (await f.coordinator.acceptDispatch(f.source, { items }));
  for (const row of receipt.dispatches) {
    f.store.db.run("UPDATE session_coordination_dispatches SET executor_session_id='logical:original-request' WHERE dispatch_id=?", [row.dispatchId]);
    await f.coordinator.runDispatch(row.dispatchId);
  }
  for (const row of receipt.dispatches) {
    const current = await f.coordinator.get(row.dispatchId);
    assert.equal(current.executor_session_id, "logical:original-request");
    assert.equal(current.status, "queued");
  }
  assert.equal(f.store.selectOne("SELECT count(*) n FROM session_coordination_dispatches WHERE parent_worker_session_id=?", [f.parent.id]).n, 2);
});

test("parent reply anchors the original request progress and survives shadow cleanup", async t => {
  const f=await requestFixture(t);
  let enter, release;
  const entered=new Promise(resolve=>{enter=resolve}), gate=new Promise(resolve=>{release=resolve});
  f.setPlanner(async()=>{enter();await gate;return {text:JSON.stringify({kind:"discussion",reply:"阶段结论",items:[]})};});
  const request=await f.admit("investigate");
  await entered;
  try {
    const shadow=(await f.requests.get(request.request_id)).shadow_session_id;
    const checklists=new ExecutionChecklistService({store:f.store});
    const plan=checklists.mutate(f.parent.id,{action:"create",expectedRevision:0,operationId:"create-plan",steps:[{text:"验证"}]},
      {logicalSessionId:shadow,ownerLogicalSessionId:"session:parent",turnId:"shadow-turn",bindingId:f.reference(shadow).bindingId}).checklist;
    const child=f.child("工作台验证");
    checklists.mutate(f.parent.id,{action:"assign",planId:plan.planId,expectedRevision:plan.revision,operationId:"assign-child",itemId:plan.steps[0].stepId,workerSessionId:child.id},{logicalSessionId:"session:parent"});
    release();await f.requests.running.get(request.request_id);await f.drainEffects();
    const reply=f.store.getSessionItem(f.source.sessionId,request.request_id+":reply");
    const card=f.store.getSessionItem(f.source.sessionId,"coordination-progress:"+plan.planId);
    assert.equal(card.coordinationProgress.replyItemId,reply.id);
    assert.equal(card.turnId,reply.turnId);
    assert.ok(card.createdAt>reply.createdAt);
  } finally { release(); }
});

test("request-planned follow-up reaches child without another summary decision", async t => {
  const f=await requestFixture(t);
  const child=f.child("Direct_request_child");f.open("direct_request_child",child.id);
  let release, enter;const entered=new Promise(resolve=>{enter=resolve;});const gate=new Promise(resolve=>{release=resolve;});
  f.setPlanner(async()=>{enter();await gate;return {text:JSON.stringify({kind:"discussion",reply:"ok",items:[]})};});
  const request=(await f.admit("new instruction"));
  await entered;
  const shadow=(await f.requests.get(request.request_id)).shadow_session_id;
  assert.ok(shadow);
  const reference=f.reference(shadow);
  const admitted=(await f.coordinator.acceptDispatch({sessionId:shadow,providerBindingId:reference.bindingId},{items:[{action:"send",workerSessionId:child.id,text:"implement now",idempotencyKey:"direct-request"}]}));
  const id=admitted.dispatches[0].dispatchId;
  await f.coordinator.runDispatch(id);
  assert.equal((await f.coordinator.get(id)).status,"queued");
  assert.notEqual((await f.coordinator.get(id)).error_code,"SHADOW_REVIEW_PENDING");
  const reclaim = await f.coordinator.acceptDispatch({sessionId:shadow,providerBindingId:reference.bindingId},{items:[{action:"request_reclamation",workerSessionId:child.id,text:"回收",idempotencyKey:"reclaim-from-request"}]});
  await f.coordinator.runDispatch(reclaim.dispatches[0].dispatchId);
  const forwarded = await f.coordinator.get(reclaim.dispatches[0].dispatchId);
  assert.equal(forwarded.error_code,null);
  assert.ok(reclaim.dispatches[0].reclamation.operationId);
  assert.equal(forwarded.operation_id,null);
  release();await f.requests.running.get(request.request_id);
  await f.drainEffects();
});

async function legacySummaryDispatch(f, child, id) {
  const now = new Date().toISOString(), recipient = f.original.shadow_session_id;
  const request = { action: "send", workerSessionId: child.id, text: "review", idempotencyKey: id };
  f.store.db.run(`INSERT INTO session_coordination_dispatches
    (dispatch_id,source_session_id,parent_worker_session_id,source_role_id,idempotency_key,request_json,runtime_json,
     mode_at_admission,target_worker_session_id,status,created_at,updated_at)
    VALUES(?,'session:parent',?,?,?,?, '{}',1,?,'waiting_dispatch',?,?)`,
    [id, f.parent.id, f.role.agentId, id, JSON.stringify(request), child.id, now, now]);
  const message = await f.mailbox.receiveEvent({ recipientSessionId: recipient, sourceType: "background", sourceId: id,
    body: request.text, intent: "action_required", idempotencyKey: "management:" + id,
    authorization: { ownerLogicalSessionId: recipient, sourceId: id, coordinationDispatchId: id, purpose: "shadow_requirement" } });
  await f.coordinator.update(id, { mailbox_message_id: message.messageId, error_code: "SHADOW_REVIEW_PENDING" });
  return id;
}

test("failed summary delivery updates original dispatch and retries only original mailbox", async t => {
  const f=await recoveryFixture(t),child=f.child("Failed_summary_child");f.open("failed_summary_child",child.id);
  const id = await legacySummaryDispatch(f, child, "summary-failure");
  const row=(await f.coordinator.get(id));
  const message=f.store.selectOne("SELECT * FROM session_mailbox_messages WHERE message_id=?",[row.mailbox_message_id]);
  const project=f.store.getAgentTask(message.operation_id);
  assert.ok(project);
  const failed=f.store.updateAgentTask(project.operationId,{status:"failed",lastError:"missing rollout",source:{...project.source,dispatchBlock:{kind:"rejected",code:"SESSION_NOT_READY"}}});
  (await f.coordinator.onRuntimeEvent("AgentWorkFailed",{task:failed}));
  assert.equal((await f.coordinator.get(id)).status,"blocked");
  assert.equal((await f.coordinator.get(id)).error_code,"SESSION_NOT_READY");
  assert.equal((await f.coordinator.get(id)).operation_id,null);
  const result=(await f.coordinator.retryDispatch(f.source,id));
  assert.equal(failed.source.dispatchBlock.kind,"settled");
  assert.equal(result.retryAction,"resume_summary_management");
  assert.equal((await f.coordinator.get(id)).mailbox_message_id,message.message_id);
  const resumed=f.store.getAgentTask(project.operationId);
  assert.equal(resumed.status,"queued");
  assert.equal(resumed.lastError,null);
  assert.equal(resumed.source.dispatchBlock,null);
  assert.equal((await f.coordinator.get(id)).operation_id,null);
});

test("summary retry does not revive unrelated or consumed management work", async t => {
  for (const invalid of ["purpose", "dispatch", "adopted", "completed_dispatch"]) await t.test(invalid, async t => {
    const f=await recoveryFixture(t),child=f.child(`Retry_boundary_${invalid}`);f.open(`retry_boundary_${invalid}`,child.id);
    const id = await legacySummaryDispatch(f, child, `boundary:${invalid}`);
    const row=(await f.coordinator.get(id));
    const message=f.store.selectOne("SELECT * FROM session_mailbox_messages WHERE message_id=?",[row.mailbox_message_id]);
    const project=f.store.getAgentTask(message.operation_id);
    f.store.updateAgentTask(project.operationId,{status:"failed",source:{...project.source,dispatchBlock:{kind:"rejected"}}});
    (await f.coordinator.update(id,{status:invalid==="completed_dispatch"?"completed":"blocked",error_code:"TEST_REJECTION"}));
    if(invalid==="adopted")f.store.db.run("UPDATE session_mailbox_messages SET disposition='adopted' WHERE message_id=?",[message.message_id]);
    if(invalid==="purpose" || invalid==="dispatch") {
      const authorization=JSON.parse(message.authorization_json);
      if(invalid==="purpose")authorization.purpose="parent_report";
      else authorization.coordinationDispatchId="unrelated";
      f.store.db.run("UPDATE session_mailbox_messages SET authorization_json=? WHERE message_id=?",[JSON.stringify(authorization),message.message_id]);
    }
    (await assert.rejects(async ()=>(await f.coordinator.retryDispatch(f.source,id)),{code:"DISPATCH_RECEIPT_NOT_FOUND"}));
    assert.equal(f.store.getAgentTask(project.operationId).status,"failed");
  });
});

test("host owns batch and receipt even if legacy planner returns an arbitrary batch", async t => {
 const f=await requestFixture(t);
 f.setPlanner(async()=>({text:JSON.stringify({kind:"dispatch",reply:"model prose should not appear",batchId:"progress:foreign-or-invented",presentation:"message",items:[{action:"create",workerSessionId:null,title:"Host_owned_batch",text:"implement module",agentId:f.role.agentId}]})}));
 const request=(await f.admit("implement"));await f.requests.running.get(request.request_id);
 const row=(await f.requests.get(request.request_id));
 assert.equal(row.status,"completed");assert.match(row.response_item_id,/^coordination-progress:/);
 assert.ok(f.store.getSessionItem(f.source.sessionId,row.response_item_id));
 assert.equal(f.store.getSessionItem(f.source.sessionId,`${request.request_id}:reply`),null);
 const dispatches=JSON.parse(row.dispatch_json);assert.equal(dispatches.length,1);
 assert.notEqual((await f.coordinator.get(dispatches[0].dispatchId)).progress_batch_id,"progress:foreign-or-invented");
 await f.drainEffects();
});

test("a mixed batch exposes each dispatch once, including pagination and exact plan lookup",async t=>{
  const f=await requestFixture(t);
  f.pauseEffects();
  const owner="session:parent",checklists=new ExecutionChecklistService({store:f.store});
  const first=f.child("Assigned"),second=f.child("Independent");
  f.open("assigned",first.id);f.open("independent",second.id);
  const context={model:true,logicalSessionId:owner,instructionId:"mixed",turnId:"original",bindingId:f.source.providerBindingId};
  const plan=checklists.mutate(f.parent.id,{action:"create",operationId:"mixed",expectedRevision:0,steps:[{text:"Original work"}]},context).checklist;
  const batch=await f.coordinator.acceptDispatch(f.source,{items:[first,second].map(child=>({
    action:"send",workerSessionId:child.id,text:"Work",idempotencyKey:"mixed-"+child.id
  }))});
  checklists.repository.bindBatch(plan.planId,batch.batchId);
  checklists.mutate(f.parent.id,{action:"assign",planId:plan.planId,expectedRevision:plan.revision,operationId:"bind",
    itemId:plan.steps[0].stepId,dispatchId:batch.dispatches[0].dispatchId},context);
  const progress=f.coordinator.progress;
  const grouped=await progress.refreshGroup(plan.planId);
  const remaining=await progress.refresh(batch.batchId);
  assert.deepEqual(grouped.items.map(i=>i.workerSessionId),[first.id]);
  assert.deepEqual(remaining.items.map(i=>i.workerSessionId),[second.id]);
  assert.deepEqual((await progress.page(owner,batch.batchId,0)).items.map(i=>i.workerSessionId),[second.id]);
  const source={type:"mailbox_event",coordinationPurpose:"shadow_report",coordinationDispatchId:batch.dispatches[1].dispatchId};
  assert.equal(await f.turns.executionContext(f.parent,owner,source,null),null);
  source.coordinationDispatchId=batch.dispatches[0].dispatchId;
  assert.equal((await f.turns.executionContext(f.parent,owner,source,null)).plan.planId,plan.planId);
  source.mailboxMessageId="mail:obsolete";
  assert.equal(await f.turns.executionContext(f.parent,owner,source,null),null);
  const original={type:"mailbox_event",executionPlanId:plan.planId};
  const stepId=plan.steps[0].stepId;
  const feedback=async (resourceKind,resourceId,dependencyPlanId=null)=>f.turns.continuationGaps(f.parent,owner,original,{
    kind:"discussion",items:[],progressUpdates:[],continuationPlans:[{stepId,action:"wait",resourceKind,resourceId,dependencyPlanId}]
  });
  assert.equal((await feedback("step",stepId,plan.planId))[0].code,"CHECKLIST_DEPENDENCY_CYCLE");
  assert.equal((await feedback("dispatch",batch.dispatches[1].dispatchId))[0].code,"CHECKLIST_INVALID_DEPENDENCY");
  assert.equal((await feedback("operation","absent"))[0].code,"CHECKLIST_INVALID_DEPENDENCY");
  const assigned=batch.dispatches[0].dispatchId;
  const independent={dispatchId:batch.dispatches[1].dispatchId,workerSessionId:second.id};
  const review={kind:"discussion",items:[],progressUpdates:[{workerSessionId:second.id,outcome:"ready"}],
    continuationPlans:[{stepId,action:"wait",resourceKind:"dispatch",resourceId:assigned}]};
  const gaps=()=>f.turns.continuationGaps(f.parent,owner,original,review,[independent]);
  assert.deepEqual(await gaps(),[]);
  const setStatus=status=>f.store.db.run("UPDATE session_coordination_dispatches SET status=? WHERE dispatch_id=?",[status,assigned]);
  setStatus("completed");
  const operationId=(await f.coordinator.get(assigned)).operation_id;
  assert.ok(operationId);
  // A dispatch marker alone does not retire its still-queued operation.
  assert.deepEqual(await feedback("dispatch",assigned),[]);
  f.store.updateAgentTask(operationId,{status:"completed",targetTurnId:"turn:assigned"});
  assert.deepEqual(await gaps(),[]);
  const [uncovered]=await feedback("dispatch",assigned);
  assert.equal(uncovered.stepId,stepId);
  assert.match(uncovered.reason,/没有有效执行/);
  assert.deepEqual(await feedback("operation",operationId),[uncovered]);
  for (const status of ["cancelled","failed"]) {
    setStatus(status);
    const [gap]=await gaps();
    assert.equal(gap.code,"CHECKLIST_INVALID_DEPENDENCY");
    assert.equal(gap.stepId,stepId);
    assert.equal(gap.resourceId,assigned);
  }
  assert.deepEqual(checklists.repository.waits(plan.planId),[]);
});

test("a supplement to a grouped batch gets one receipt beside its own message, including on history repair", async t => {
  const f=await requestFixture(t);
  f.pauseEffects();
  const owner="session:parent",sessionId=f.source.sessionId;
  const first=(await f.admit("first")),next=(await f.admit("continue"));
  for(const r of [first,next]) f.store.upsertTimelineItemProjection(sessionId,{id:r.message_id,type:"userMessage",text:r.message_id,createdAt:r.created_at});
  const checklists=new ExecutionChecklistService({store:f.store});
  f.coordinator.progress.checklists=checklists;
  const plan=checklists.mutate(f.parent.id,{action:"create",operationId:"group-receipt",expectedRevision:0,steps:[{text:"Implement"}]},
    {logicalSessionId:owner,instructionId:first.message_id,turnId:"original",bindingId:f.source.providerBindingId}).checklist;
  const child=f.child("Group_receipt_child"); f.open("group_receipt_child",child.id);
  const accepted=(await f.coordinator.acceptDispatch(f.source,{items:[{action:"send",workerSessionId:child.id,text:"implement",idempotencyKey:"group-receipt:child"}]}));
  checklists.repository.bindBatch(plan.planId,accepted.batchId);
  checklists.mutate(f.parent.id,{action:"assign",planId:plan.planId,itemId:plan.steps[0].stepId,dispatchId:accepted.dispatches[0].dispatchId,
    operationId:"group-receipt:assign",expectedRevision:plan.revision},{logicalSessionId:owner});
  (await f.requests.publishDispatch(first.request_id,accepted));
  const groupId=`coordination-progress:${plan.planId}`;
  assert.equal((await f.requests.get(first.request_id)).response_item_id,groupId);
  assert.ok(f.store.getSessionItem(sessionId,groupId));
  (await f.requests.publishDispatch(next.request_id,{...accepted,dispatches:[{...accepted.dispatches[0],reused:true}]}));
  const replyId=next.request_id+":reply";
  assert.equal((await f.requests.get(next.request_id)).response_item_id,replyId);
  assert.match(f.store.getSessionItem(sessionId,replyId).text,/复用 1/);
  assert.equal((await f.requests.dependency(next.request_id)).dispatches[0].dispatchId,accepted.dispatches[0].dispatchId);
  assert.equal(f.events.filter(e=>e.scope?.sessionId===sessionId && e.payload.item?.id===replyId).length,1);
  f.store.removeItem(sessionId,replyId);
  (await f.seedRequest(next.request_id,{response_item_id:`coordination-progress:${accepted.batchId}`}));
  const {migrateDispatchResponses}=await import("../src/store/migrations/mailboxTimelineMigrations.mjs");
  prepareLegacySchemaFixture(f.store.db);
  for(let i=0;i<2;i++) migrateDispatchResponses({db:f.store.db,selectAll:(...args)=>f.store.selectAll(...args),selectOne:(...args)=>f.store.selectOne(...args),runDataMigrationOnce:(_key,fn)=>fn()});
  assert.equal(f.store.migrate(), true);
  const repaired=f.store.getSessionItem(sessionId,replyId);
  assert.equal(JSON.parse(repaired.rawMetadataJSON).replyToMessageId,next.message_id);
  assert.equal(JSON.parse(repaired.rawMetadataJSON).coordinationEvent.kind,"receipt");
  assert.equal((await f.requests.get(next.request_id)).response_item_id,replyId);
  assert.equal(f.store.getItems(sessionId).filter(item=>item.type==="coordinationProgress").length,1);
});

test("request failure without any partial reply remains visible after request reclamation", async t => {
 const f=await requestFixture(t);f.setPlanner(async()=>{throw Object.assign(new Error("planner unavailable"),{code:"TEST_FAILURE"});});
 const request=(await f.admit("failure"));await f.requests.running.get(request.request_id);await f.drainEffects();
 const row=(await f.requests.get(request.request_id));assert.equal(row.status,"failed");
 const item=f.store.getSessionItem(f.source.sessionId,`${request.request_id}:reply`);
 assert.ok(item);assert.match(item.text,/planner unavailable/);
 assert.equal(JSON.parse(item.rawMetadataJSON).coordinationEvent.kind,"failure");
 assert.equal(row.response_item_id,item.id);
});

test("terminal child executions with no final prose reach the summary mailbox once", async t => {
 const f=await recoveryFixture(t),child=f.child("No_final_prose");const childMeta=f.open("no_final_prose",child.id);
 const accepted=(await f.coordinator.acceptDispatch(f.source,{items:[{action:"send",workerSessionId:child.id,text:"run",idempotencyKey:"no-prose"}]}));
 const id=accepted.dispatches[0].dispatchId;
 // Bind a real failed execution directly to isolate result collection from management admission.
 const project=f.store.enqueueAgentTask({operationId:"failed:no-prose",agentId:f.role.agentId,sessionId:childMeta.sessionId,kind:"user",priority:50,text:"run",source:{type:"desktop"}});
 f.store.updateAgentTask(project.operationId,{status:"failed",lastError:"provider crashed"});
 (await f.coordinator.update(id,{operation_id:project.operationId,status:"failed",error_message:"provider crashed"}));
 (await f.coordinator.flushReports());const row=(await f.coordinator.get(id));assert.ok(row.report_message_id);
 const msg=f.store.selectOne("SELECT * FROM session_mailbox_messages WHERE message_id=?",[row.report_message_id]);
 assert.match(msg.body,/execution_failed/);assert.match(msg.body,/provider crashed/);
 (await f.coordinator.flushReports());assert.equal((await f.coordinator.get(id)).report_message_id,msg.message_id);
});

test("historical idle-probe cancellations are corrected only for an unambiguous completed child turn",async t=>{
  const f=await fixture(t),{repairCompletedDispatchTurns}=await import("../src/store/migrations/taskCoordinationMigrations.mjs");
  const meta=f.open("settled_project",f.child("Settled_project").id);
  for(const kind of ["idle","manual","ambiguous"]){
    const id="operation:"+kind,turnId="turn:"+kind;
    f.store.enqueueAgentTask({operationId:id,sessionId:meta.sessionId,agentId:f.role.agentId,kind:"user",text:"project",priority:1});
    f.store.updateAgentTask(id,{status:"running",targetTurnId:turnId});
    const timestamp=new Date().toISOString(),finalId="final:"+kind;
    f.store.upsertTimelineItemProjection(meta.sessionId,{type:"agentMessage",id:finalId,turnId,status:"completed",createdAt:timestamp,text:"finished"});
    const turn={sessionId:meta.sessionId,bindingId:meta.providerBindingId,routingVersion:1,turnId,executionStatus:"completed",endedAt:timestamp,finalItemId:finalId};
    f.store.upsertSessionTurn(turn);
    if(kind==="ambiguous")f.store.upsertSessionTurn({...turn,bindingId:"other-binding"});
    assert.equal(f.store.terminalTurnForAgentWork(f.store.getAgentTask(id))?.status,kind==="ambiguous"?undefined:"completed");
    f.store.updateAgentTask(id,{status:"cancelled",lastError:"Provider stopped after dispatch; message was not resent.",
      cancellation:{actor:kind==="manual"?"user":"runtime_recovery",reason:"PROVIDER_STOPPED_AFTER_DISPATCH"}});
  }
  prepareLegacySchemaFixture(f.store.db);
  repairCompletedDispatchTurns({db:f.store.db,selectAll:(...args)=>f.store.selectAll(...args),runDataMigrationOnce:(_key,fn)=>fn()});
  assert.equal(f.store.migrate(), true);
  assert.equal(f.store.getAgentTask("operation:idle").status,"completed");
  assert.equal(f.store.getAgentTask("operation:idle").executionEvidence.cancellation,undefined);
  assert.equal(f.store.getAgentTask("operation:manual").status,"cancelled");
  assert.equal(f.store.getAgentTask("operation:ambiguous").status,"cancelled");
});

test("host batch resolution ignores unrelated and ambiguous batches",async t=>{
 const f=await fixture(t);const a=(await f.coordinator.acceptDispatch(f.source,{items:[f.item('batch-resolution')]}));
 const service=f.coordinator.progress;
 assert.equal(await service.resolveHostBatch({ownerId:'session:parent',workerSessionId:f.parent.id,source:{type:'desktop'}}),null);
 assert.equal(await service.resolveHostBatch({ownerId:'session:parent',workerSessionId:f.parent.id,source:{type:'mailbox_event',coordinationPurpose:'parent_report',coordinationDispatchId:a.dispatches[0].dispatchId}}),a.batchId);
 assert.equal(await service.resolveHostBatch({ownerId:'logical:foreign',workerSessionId:f.parent.id,source:{type:'mailbox_event',coordinationPurpose:'parent_report',coordinationDispatchId:a.dispatches[0].dispatchId}}),null);
});

test("historical generated dispatch receipts are migrated by provenance without matching prose",async t=>{
 const f=await requestFixture(t);f.pauseEffects();
 const row=(await f.admit("old dispatch"));
 (await f.seedRequest(row.request_id,{response_item_id:`${row.request_id}:reply`,dispatch_json:JSON.stringify([{dispatchId:"legacy-dispatch"}])}));
 f.store.upsertTimelineItemProjection(f.source.sessionId,{id:`${row.request_id}:reply`,turnId:row.request_id,type:"agentMessage",text:"arbitrary translated generated text",status:"completed",createdAt:new Date().toISOString(),rawMetadataJSON:JSON.stringify({executionMode:"coordination-request",requestId:row.request_id})});
 const {migrateMailboxTimeline}=await import('../src/store/migrations/mailboxTimelineMigrations.mjs');
 prepareLegacySchemaFixture(f.store.db);
 const repair = () => migrateMailboxTimeline({db:f.store.db,selectAll:(...a)=>f.store.selectAll(...a),selectOne:(...a)=>f.store.selectOne(...a),runDataMigrationOnce:(key,fn)=>{if(key==='coordination-host-receipts-v1')fn();}});
 f.store.db.run("UPDATE tasks SET deletion_status='deleting' WHERE id=?", [f.parent.id]);
 repair();
 assert.equal(f.store.selectOne("SELECT text FROM session_items WHERE session_id=? AND id=?",
   [f.source.sessionId, row.request_id+":reply"]).text, "arbitrary translated generated text");
 f.store.db.run("UPDATE tasks SET deletion_status=NULL WHERE id=?", [f.parent.id]);
 repair();
 assert.equal(f.store.migrate(), true);
 const item=f.store.getSessionItem(f.source.sessionId,`${row.request_id}:reply`);
 assert.equal(JSON.parse(item.rawMetadataJSON).coordinationEvent.kind,"receipt");assert.equal(item.text,"已受理 1 项指令。");
});

test("host resolves manual child evidence without requiring the model to copy a message ID",async t=>{
 const f=await recoveryFixture(t),child=f.child('Manual_evidence');const meta=f.open('manual_evidence',child.id);
 historyItem(f,meta.sessionId,'manual-final','Independent result ready');
 assert.deepEqual((await f.shadow.deliveryEvidence(child.id)),['manual-final']);
 const unrelated=f.child('Unrelated_evidence');f.open('unrelated_evidence',unrelated.id);
 (await assert.rejects(async ()=>(await f.shadow.deliveryEvidence(unrelated.id)),{code:'SHADOW_REVIEW_EVIDENCE_UNAVAILABLE'}));
});

test("coordination accepts provider-bound input above 64 KiB without dropping context",async t=>{
 const f=await requestFixture(t),large='完整上下文'.repeat(20000);
 f.requests.buildContext=async()=>({prompt:large});
 f.setPlanner(async input=>{assert.ok(Buffer.byteLength(input.prompt)>65536);assert.equal(JSON.parse(input.prompt).requestContext.conversation.instructions,large);return {text:JSON.stringify({kind:'discussion',reply:'已读取',items:[]})};});
 const row=(await f.admit('简短问题'));await f.requests.running.get(row.request_id);
 assert.equal((await f.requests.get(row.request_id)).status,'completed');await f.drainEffects();
});

test("read evidence above former aggregate cap remains available across model rounds",async t=>{
 const f=await restrictedFixture(t);let calls=0;
 f.turns.readOnly.contextRead={execute:({arguments:args})=>{
  assert.equal(args.target_type,"session");
  assert.equal(args.target_id,f.parent.id);
  return {text:'证据'.repeat(9000),truncated:false};
 }};
 f.run(async input=>{
  const payload=JSON.parse(input.prompt);
  if(++calls===1)return {text:JSON.stringify({kind:'read',reply:'',items:[],queries:['one','two','three'].map(section=>readQuery('read_resource',{section}))})};
  assert.equal(payload.readResults.length,3);for(const read of payload.readResults)assert.equal(read.result.text.length,18000);
  assert.ok(Buffer.byteLength(input.prompt)>65536);return {text:JSON.stringify({kind:'discussion',reply:'证据完整',items:[]})};
 });
 await f.application.sendMessage(f.source.sessionId,'调查',{idempotencyKey:'large-evidence'});assert.equal(f.terminals.at(-1).status,'completed');
});

test("coordination awaits Artifact body reads and returns their actual errors without dispatch",async t=>{
 for(const provider of ['codex-app-server','claude-sdk','openclacky'])await t.test(provider,async t=>{
  const f=await restrictedFixture(t,provider);let calls=0;
  f.turns.readOnly.artifacts={readDocument:async(context,target)=>{
   await nextTick();assert.ok(context.turnExecutionId);assert.equal(context.sessionId,f.source.sessionId);
   if(target==='artifact:bad')throw Object.assign(new Error('Artifact Reference is revoked; choose an active locator.'),{code:'ARTIFACT_NOT_FOUND_OR_FORBIDDEN'});
   return {artifactId:target,content:'完整文档正文',complete:true,version:2,contentHash:'a'.repeat(64)};
  }};
  f.run(async input=>{
   const payload=JSON.parse(input.prompt);
   if(++calls===1)return {text:JSON.stringify({kind:'read',reply:'',items:[],queries:['artifact:good','artifact:bad'].map(targetId=>readQuery('read_resource',{targetType:'artifact',targetId,section:'body'}))})};
   assert.equal(payload.readResults[0].result.content,'完整文档正文');
   assert.match(payload.readResults[1].result.message,/revoked; choose an active locator/);
   assert.equal(payload.readResults[1].result.targetId,'artifact:bad');
   assert.match(input.developerInstructions,/do not dispatch a child, request a pasted copy/);
   return {text:JSON.stringify({kind:'discussion',reply:'已读取原文并直接汇报',items:[]})};
  });
  await f.application.sendMessage(f.source.sessionId,'读文档并汇报',{idempotencyKey:'artifact-body'});
  assert.equal(f.terminals.at(-1).status,'completed');assert.equal((await f.coordinator.listForParent(f.parent.id)).length,0);
 });
});

test("unchanged queries are reused while changed target facts invalidate the cache",async t=>{
 const f=await restrictedFixture(t);let calls=0,executions=0;
 const child=f.child('Cached_read');f.open('cached_read',child.id);
 const original=f.turns.readOnly.execute.bind(f.turns.readOnly);
 f.turns.readOnly.execute=(...args)=>{if(args[2].tool==='read_task')executions++;return original(...args);};
 const query=readQuery('read_task',{workerSessionId:child.id});
 f.run(async input=>{
  const payload=JSON.parse(input.prompt);calls++;
  if(calls===3)f.store.db.run("UPDATE logical_sessions SET execution_status='running' WHERE session_kind='worker' AND logical_session_id=?",[child.id]);
  if(calls<=3)return {text:JSON.stringify({kind:'read',reply:'',items:[],queries:[query]})};
  assert.equal(executions,2);assert.equal(payload.readResults.at(-1).result.task.executionStatus,'running');
  return {text:JSON.stringify({kind:'discussion',reply:'已核实',items:[]})};
 });
 await f.application.sendMessage(f.source.sessionId,'状态',{idempotencyKey:'query-reuse'});assert.equal(f.terminals.at(-1).status,'completed');
});

test("first model call receives actual child execution timing and explicit gaps",async t=>{
 const f=await restrictedFixture(t);
 const accepted=(await f.coordinator.acceptDispatch(f.source,{items:[f.item('diagnostic-target')]}));
 await f.coordinator.runDispatch(accepted.dispatches[0].dispatchId);
 const dispatch=(await f.coordinator.get(accepted.dispatches[0].dispatchId));
 f.store.updateAgentTask(dispatch.operation_id,{status:'running',startedAt:'2026-11-15T01:00:00.000Z',targetTurnId:'diagnostic-turn'});
 f.store.upsertTimelineItemProjection(f.store.getAgentTask(dispatch.operation_id).sessionId,{id:'diagnostic-command',turnId:'diagnostic-turn',type:'commandExecution',title:'Test runner',text:'npm test',status:'inProgress',createdAt:'2026-11-15T01:01:00.000Z'});
 f.run(async input=>{const data=JSON.parse(input.prompt).executionDiagnostics.items.find(item=>item.workerSessionId===dispatch.target_worker_session_id);assert.ok(data);assert.equal(data.currentOperation.title,'Test runner');assert.ok(data.timestamps.startedAt);assert.ok(data.evidenceGaps.includes('fine_grained_phase_timing_unavailable'));return {text:JSON.stringify({kind:'discussion',reply:'说明当前执行',items:[]})};});
 await f.application.sendMessage(f.source.sessionId,'为什么慢',{idempotencyKey:'initial-diagnostics'});assert.equal(f.terminals.at(-1).status,'completed');
});

test("creation failures and recovered failures remain visible with scoped retry metadata",async t=>{
 const f=await requestFixture(t);f.requests.createSession=async()=>{throw Object.assign(new Error('provider unavailable'),{code:'PROVIDER_UNAVAILABLE'});};
 const row=(await f.admit('创建失败'));await assert.rejects(f.requests.running.get(row.request_id),{code:"PROVIDER_UNAVAILABLE"});await f.drainEffects();
 let item=f.store.getSessionItem(f.source.sessionId,`${row.request_id}:reply`),metadata=JSON.parse(item.rawMetadataJSON);
 assert.equal(metadata.coordinationEvent.retryable,true);assert.equal(metadata.coordinationEvent.requestId,row.request_id);assert.equal(metadata.coordinationEvent.sessionId,'session:parent');
 f.store.removeItem(f.source.sessionId,item.id);(await f.seedRequest(row.request_id,{response_item_id:null}));
 (await f.requests.recover());item=f.store.getSessionItem(f.source.sessionId,`${row.request_id}:reply`);assert.ok(item);assert.match(item.text,/provider unavailable/);
 const other=(await f.admit('uncertain'));await assert.rejects(f.requests.running.get(other.request_id),{code:"PROVIDER_UNAVAILABLE"});(await f.seedRequest(other.request_id,{phase:'admitting'}));
 await assert.rejects((f.requests.retry('session:parent',other.request_id)),{code:'REQUEST_OUTCOME_UNCERTAIN'});
});


test("planner prompts distinguish routine results from requested review across Providers",async t=>{
 for(const provider of ["codex-app-server","claude-sdk"])await t.test(provider,async t=>{
  const f=await restrictedFixture(t,provider);f.output({kind:"discussion",reply:"直接回答",items:[]});
  await f.application.sendMessage(f.source.sessionId,"解释一下",{idempotencyKey:"compact-prompt"});
  const prompt=f.requests[0].developerInstructions;
  assert.match(prompt,/host detects stopped children and records routine results/);
  assert.match(prompt,/Children self-check in their own turn/);
  assert.match(prompt,/only assess delivery readiness with explicit closeoutMode=model_review/);
  assert.match(prompt,/Children need not report completion or find the shadow/);
  assert.match(prompt,/host owns batch IDs, card presentation/);
  assert.doesNotMatch(prompt,/briefly acknowledge|Return batchId=null|presentation=progress/);
  assert.equal((await f.coordinator.listForParent(f.parent.id)).length,0);
 });
});

for (const status of ['completed','failed','cancelled','unknown','waiting_input','blocked']) test(`host collects ${status} without child final prose exactly once`, async t => {
 const f=await recoveryFixture(t);
 const id=await f.finish(`observe-${status}`), row=(await f.coordinator.get(id)), project=f.store.getAgentTask(row.operation_id);
 f.store.db.run('DELETE FROM session_items WHERE session_id=?',[project.sessionId]);
 (await f.coordinator.update(id,{status,report_message_id:null}));
 (await f.coordinator.flushReports());const report=(await f.coordinator.get(id)).report_message_id;assert.ok(report);
 if(status==='unknown'){
   const recovered=await f.coordinator.get(id);
   assert.equal(recovered.status,'blocked');
   assert.equal(recovered.error_code,'DISPATCH_RECEIPT_NOT_FOUND');
 }
 const message=f.store.selectOne('SELECT * FROM session_mailbox_messages WHERE message_id=?',[report]);
 const auth=JSON.parse(message.authorization_json);assert.equal(auth.purpose,'shadow_report');
 assert.notEqual(message.recipient_session_id,'session:parent');
 assert.match(message.body,/not_assessed/);assert.match(message.body,/finalMessageId":null/);
 (await f.coordinator.validateMailbox(message,auth));
 (await f.coordinator.flushReports());assert.equal((await f.coordinator.get(id)).report_message_id,report);
 assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_mailbox_messages WHERE recipient_session_id='session:parent'").n,0);
});

async function shadowChecklistFixture(t, provider, run) {
  const f = await recoveryFixture(t,provider);
  const checklists = new ExecutionChecklistService({store:f.store});
  const continuations = new ExecutionChecklistContinuationService({store:projectWorkspaceTestStore(f.store),
    checklists,mailbox:f.mailbox,coordinator:f.coordinator});
  const plan = checklists.mutate(f.parent.id,{action:"create",operationId:"parent:plan",expectedRevision:0,steps:[{text:"Check release"}]},
    {model:true,logicalSessionId:"session:parent",instructionId:"parent:instruction",turnId:"parent:turn",bindingId:f.source.providerBindingId}).checklist;
  const route=f.store.getLogicalSession(f.original.shadow_session_id);
  const reference={sessionId:route.legacySessionId,logicalSessionId:route.logicalSessionId,bindingId:route.activeBinding.bindingId,
    routingVersion:route.routingVersion,providerId:provider};
  const turns=new CoordinationTurnService({store:projectWorkspaceTestStore(f.store),dispatch:f.coordinator,checklists,continuations,
    resolveReference:()=>reference,registry:{supports:()=>true,get:()=>({descriptor:{metadata:{backgroundExecutionPolicies:["no-tools"]}}})},
    planner:{run}});
  const send=async op=>{
    const work=f.store.updateAgentTask(op.operationId,{status:"running"});
    const result=await turns.send(reference,work.text,{idempotencyKey:work.source.mailboxMessageId,source:work.source,options:{agentTask:work}});
    return f.store.getSessionTurn(reference.sessionId,reference.bindingId,result.turnId);
  };
  return {...f,turns,reference,plan,checklists,continuations,send};
}

const releaseQuestion = (stepId,question) => ({kind:"clarification",reply:question,items:[],decisionRequest:{
  category:"authorization",question,topicKey:"release",existingDecisionId:null,recommendation:null,impact:null,stepIds:[stepId],allowsText:true,options:[]}});

for (const provider of ["codex-app-server","claude-sdk","openclacky"]) test(`${provider}: unbound child inspections never borrow a parent checklist`,async t=>{
  let calls=0;
  const f=await shadowChecklistFixture(t,provider,async input=>{
    const payload=JSON.parse(input.prompt);
    assert.equal(payload.executionContext,null);
    assert.equal(input.outputSchema.properties.decisionRequest.properties.stepIds.maxItems,0);
    if (++calls===1) return {text:JSON.stringify({kind:"read",reply:"",items:[],queries:[
      readQuery("read_checklist"),readQuery("read_continuations",{targetId:f.plan.planId}),readQuery("read_decisions")]})};
    assert.deepEqual(payload.readResults.map(r=>r.result.plan ?? r.result.items ?? null),[null,null,[]]);
    // Simulate an adapter returning a structurally valid but out-of-scope decision.
    if (calls===2) return {text:JSON.stringify(releaseQuestion(f.plan.steps[0].stepId,"Borrowed question?"))};
    assert.equal(payload.continuationGaps[0].code,"CHECKLIST_DECISION_SCOPE_INVALID");
    return {text:JSON.stringify({kind:"discussion",reply:"独立子任务已核对。",items:[]})};
  });
  const child=f.child("Independent"),session=f.open("independent",child.id);
  f.store.enqueueAgentTask({operationId:"child:manual",sessionId:session.sessionId,agentId:f.role.agentId,kind:"user",priority:50,text:"Inspect",source:{type:"desktop"}});
  f.store.updateAgentTask("child:manual",{status:"completed",targetTurnId:"manual:turn"});
  await f.coordinator.recover();await nextTick();
  const mail=f.store.selectOne("SELECT operation_id FROM session_mailbox_messages WHERE source_id='child:manual'");
  const turn=await f.send(f.store.getAgentTask(mail.operation_id));
  assert.equal(turn.execution_status,"completed",turn.failure_json);
  assert.equal(calls,3);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_coordination_dispatches").n,0);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM coordination_decisions").n,0);
  assert.deepEqual(f.checklists.repository.waits(f.plan.planId),[]);
  assert.equal(f.store.getItems(f.reference.sessionId).some(item=>item.id.endsWith(":failure")),false);
});

for (const repeated of [false,true]) test(`a schema rejection by the adapter has one repair opportunity (repeated=${repeated})`,async t=>{
  let calls=0;
  const f=await shadowChecklistFixture(t,"codex-app-server",async input=>{
    if (++calls===1 || repeated) throw Object.assign(new Error("Invalid output"),{code:"BACKGROUND_OUTPUT_INVALID"});
    assert.equal(JSON.parse(input.prompt).continuationGaps[0].code,"BACKGROUND_OUTPUT_INVALID");
    return {text:JSON.stringify({kind:"discussion",reply:"已检查。",items:[]})};
  });
  const {turnId}=await f.turns.send(f.reference,"检查子任务",{idempotencyKey:"schema-repair",
    source:{type:"mailbox_event",coordinationPurpose:"shadow_report"}});
  const turn=f.store.getSessionTurn(f.reference.sessionId,f.reference.bindingId,turnId);
  assert.equal(calls,2);
  assert.equal(turn.execution_status,repeated?"failed":"completed",turn.failure_json);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_coordination_dispatches").n,0);
});

test("an invalid checklist binding is never stripped to turn a rejected dispatch into new work",async t=>{
  let calls=0;
  const f=await shadowChecklistFixture(t,"codex-app-server",async ()=>{
    calls++;
    return {text:JSON.stringify({kind:"dispatch",reply:"",items:[{action:"create",workerSessionId:null,title:"Unapproved",text:"Work",
      agentId:f.role.agentId,checklistBinding:{planId:f.plan.planId,stepId:f.plan.steps[0].stepId}}]})};
  });
  const {turnId}=await f.turns.send(f.reference,"检查子任务",{idempotencyKey:"wrong-binding",
    source:{type:"mailbox_event",coordinationPurpose:"shadow_report"}});
  const turn=f.store.getSessionTurn(f.reference.sessionId,f.reference.bindingId,turnId);
  assert.equal(calls,2);
  assert.equal(JSON.parse(turn.failure_json).code,"CHECKLIST_DISPATCH_BINDING_INVALID");
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_coordination_dispatches").n,0);
});

for (const repeated of [false,true]) test(`a checklist refreshes changed requirements only once before admission (repeated=${repeated})`,async t=>{
  let calls=0;
  const f=await shadowChecklistFixture(t,"codex-app-server",async input=>{
    const payload=JSON.parse(input.prompt);
    assert.equal(payload.executionContext.plan.planId,f.plan.planId);
    if (++calls===1 || repeated) await f.shadow.revise("session:parent");
    return {text:JSON.stringify(releaseQuestion(f.plan.steps[0].stepId,calls===1?"旧版本是否发布？":"最新版本是否发布？"))};
  });
  await f.continuations.reconcile(f.plan.planId);
  const op=f.store.getAgentTask(f.checklists.repository.runtime(f.plan.planId).operationId);
  const turn=await f.send(op);
  assert.equal(calls,2,turn.failure_json);
  assert.equal(turn.execution_status,repeated?"failed":"completed",turn.failure_json);
  if (repeated) assert.equal(JSON.parse(turn.failure_json).code,"SHADOW_REQUIREMENT_CHANGED");
  assert.deepEqual(f.store.getItems(f.source.sessionId).filter(i=>i.type==="userInput").map(i=>i.text),repeated?[]:["最新版本是否发布？"]);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_coordination_dispatches").n,0);
});

test("a live dispatch taking over during shadow planning ends the old continuation without another send",async t=>{
  let calls=0;
  const f=await shadowChecklistFixture(t,"codex-app-server",async ()=>{
    calls++;
    const child=f.child("Already_running");
    f.open("already_running",child.id);
    const batch=await f.coordinator.acceptDispatch(f.source,{items:[
      {action:"send",workerSessionId:child.id,text:"Release",idempotencyKey:"release:once"}]});
    const {dispatchId}=batch.dispatches[0];
    await f.coordinator.runDispatch(dispatchId);
    f.checklists.mutate(f.parent.id,{action:"assign",planId:f.plan.planId,expectedRevision:f.plan.revision,
      operationId:"release:assignment",itemId:f.plan.steps[0].stepId,dispatchId},{logicalSessionId:"session:parent"});
    await f.shadow.revise("session:parent");
    return {text:JSON.stringify(releaseQuestion(f.plan.steps[0].stepId,"旧要求是否发布？"))};
  });
  await f.continuations.reconcile(f.plan.planId);
  const op=f.store.getAgentTask(f.checklists.repository.runtime(f.plan.planId).operationId);
  const turn=await f.send(op);
  assert.equal(turn.execution_status,"completed",turn.failure_json);
  assert.equal(calls,1);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_coordination_dispatches").n,1);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM coordination_decisions").n,0);
  assert.equal(f.checklists.read(f.parent.id,{planId:f.plan.planId}).steps[0].status,"pending");
});

test('manual child completion is inspected after recovery without synthetic dispatches or upward messages',async t=>{
 const f=await recoveryFixture(t), child=f.child('Manual_stop'), meta=f.open('manual_stop',child.id);
 const project=f.store.enqueueAgentTask({operationId:'manual:finished',sessionId:meta.sessionId,agentId:f.role.agentId,kind:'user',priority:50,text:'independent work',source:{type:'desktop'}});
 f.store.updateAgentTask(project.operationId,{status:'completed',targetTurnId:'manual:turn'});
 (await f.coordinator.recover());await nextTick();
 const message=f.store.selectOne("SELECT * FROM session_mailbox_messages WHERE source_id='manual:finished'");assert.ok(message);
 (await f.coordinator.validateMailbox(message,JSON.parse(message.authorization_json)));
 (await f.coordinator.recover());await nextTick();
 assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_mailbox_messages WHERE source_id='manual:finished'").n,1);
 assert.equal(f.store.selectOne('SELECT COUNT(*) n FROM session_coordination_dispatches WHERE target_worker_session_id=?',[child.id]).n,0);
 assert.equal(f.store.selectOne('SELECT COUNT(*) n FROM session_collaboration_messages').n,0);
});

test("a direct parent stop pauses idle and running children and reports each outcome", async t => {
  const { createParentChildStop, parseParentChildStop } = await import("../src/application/parentChildStop.mjs");
  const { manualChildHold } = await import("../src/application/manualChildStop.mjs");
  const f = await recoveryFixture(t);
  const running = f.child("Running_child"), idle = f.child("Idle_child");
  const active = f.open("running_child", running.id, { status: "idle" });
  const idleSession = f.open("idle_child", idle.id, { status: "idle" });
  const enqueue = (operationId, sessionId, text, type) => f.store.enqueueAgentTask({
    operationId, sessionId, agentId: f.role.agentId, text, kind: "user", priority: 5, source: { type }
  });
  const command = enqueue("parent-stop-command", f.source.sessionId, "先停止子任务吧，我要总览一下问题出在哪里，为什么又卡住了", "desktop");
  enqueue("active-child-project", active.sessionId, "Execute", "mailbox_event");
  f.store.claimAgentTask("active-child-project");
  f.store.updateAgentTask("active-child-project", { targetTurnId: "child-turn" });
  const queued = enqueue("idle-child-queued", idleSession.sessionId, "Wait", "mailbox_event");
  enqueue("idle-child-old-user", idleSession.sessionId, "Older queued instruction", "desktop");
  f.store.db.run("UPDATE agent_operations SET created_at=? WHERE operation_id=?", ["2000-01-01T00:00:00.000Z", "idle-child-old-user"]);
  const calls = [];
  const stop = createParentChildStop({ store: projectWorkspaceTestStore(f.store), interrupt: async (sessionId, source, options) => {
    calls.push({ sessionId, source, options });
    assert.ok(manualChildHold(f.store, running.id));
    assert.ok(manualChildHold(f.store, idle.id));
    f.store.updateAgentTask("active-child-project", { status: "cancelled" });
  } });
  const reference = { sessionId: f.source.sessionId, logicalSessionId: "session:parent", bindingId: f.source.providerBindingId,
    metadata: { session: f.store.getSession(f.source.sessionId) } };
  const parsed = parseParentChildStop({ text: command.text });
  assert.deepEqual(parsed, { selector: null });
  assert.equal(parseParentChildStop({ text: "停止子任务吗？" }), null);
  const receipt = await stop(reference, command, parsed);
  assert.equal(receipt.results.find(row => row.workerSessionId === running.id).state, "stopped");
  assert.deepEqual(receipt.results.find(row => row.workerSessionId === idle.id),
    { workerSessionId: idle.id, title: f.store.getWorkerSession(idle.id).title, state: "paused_idle", queued: 2 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.expectedTurnId, "child-turn");
  assert.equal((await f.mailbox.dispatchDecision(queued)).code, "CHILD_PAUSED_BY_USER");
  assert.equal((await f.mailbox.dispatchDecision(f.store.getAgentTask("idle-child-old-user"))).code, "CHILD_PAUSED_BY_USER");
  assert.equal(f.store.getAgentTask(queued.operationId).status, "queued");
  assert.deepEqual(await stop(reference, f.store.getAgentTask(command.operationId), parsed), receipt);
  assert.equal(calls.length, 1);
  assert.throws(() => stop(reference, { ...command, source: { type: "mailbox_event" } }, parsed), { code: "CHILD_STOP_USER_REQUIRED" });
});

test("manual child interrupt holds automation while direct child messages remain available", async t => {
  const { recordManualChildStop, manualChildHold, MANUAL_CHILD_STOP } = await import("../src/application/manualChildStop.mjs");
  const f = await recoveryFixture(t);
  const id = await f.finish("manual-hold");
  const row = (await f.coordinator.get(id));
  const project = f.store.getAgentTask(row.operation_id);
  recordManualChildStop(f.store, project.sessionId, project.targetTurnId, { type: "verification_budget" });
  assert.equal(manualChildHold(f.store, row.target_worker_session_id), null);
  assert.equal(recordManualChildStop(f.store, project.sessionId, project.targetTurnId, { type: "remote-client" }), true);
  (await f.coordinator.update(id, { status: "cancelled", report_message_id: null }));
  (await f.coordinator.flushReports());
  assert.ok((await f.coordinator.get(id)).report_message_id);
  assert.equal(manualChildHold(f.store, row.target_worker_session_id).operationId, project.operationId);
  assert.equal(manualChildHold(f.store, f.parent.id), null);

  const enqueue = (operationId, text, type) => f.store.enqueueAgentTask({
    operationId, sessionId: project.sessionId, agentId: f.role.agentId, kind: "user", priority: 0, text, source: { type }
  });
  const queued = enqueue("queued:automatic", "恢复自动推进", "mailbox_event");
  assert.equal((await f.mailbox.dispatchDecision(queued)).code, MANUAL_CHILD_STOP);
  const manual = enqueue("queued:manual", "检查工作区", "desktop");
  assert.equal((await f.mailbox.dispatchDecision(manual)).allowed, true);
  f.store.updateAgentTask(manual.operationId, { status: "completed" });
  assert.ok(manualChildHold(f.store, row.target_worker_session_id));

  const resume = enqueue("queued:resume", "恢复自动推进", "desktop");
  f.store.db.run("UPDATE agent_operations SET created_at=? WHERE operation_id=?", ["2099-01-01T00:00:00.000Z", resume.operationId]);
  f.store.updateAgentTask(resume.operationId, { status: "completed" });
  assert.equal(manualChildHold(f.store, row.target_worker_session_id), null);
});

test('ordinary queue busy telemetry never schedules a summary inspection',async t=>{
 const f=await recoveryFixture(t),id=await f.finish('quiet-busy');
 for(const code of ['SESSION_BUSY','CHANNEL_BATCH_WAIT','SESSION_RECOVERING']){
  (await f.coordinator.update(id,{status:'blocked',error_code:code,report_message_id:null}));(await f.coordinator.flushReports());
  assert.equal((await f.coordinator.get(id)).report_message_id,null);
 }
});

for(const provider of ['codex-app-server','claude-sdk']) test(`unrequested ready opinions cannot authorize automatic child delivery (${provider})`,async t=>{
 const f=await restrictedFixture(t,provider);
 const shadow=new ShadowSessionService({store:projectWorkspaceTestStore(f.store),createSession:async()=>f.store.getSession(f.open('outcome_shadow',f.parent.id,{deferWorkerSessionProjection:true,status:'idle'}).sessionId)});
 f.coordinator.shadow=shadow;const delegation=await shadow.ensure('session:parent');
 const children=[f.child('Ready_one'),f.child('Ready_two')];
 for(const [i,child]of children.entries()){const meta=f.open(`outcome_child_${i}`,child.id);historyItem(f,meta.sessionId,`outcome-final-${i}`,'Assigned result completed');}
 const unfinished=f.child('Needs_more_project');f.open('unfinished_outcome',unfinished.id);
 const started=[];shadow.deliverChild=async id=>{started.push(id);return {operationId:`delivery:${id}`};};
 const reference=f.store.getLogicalSession(delegation.shadow_session_id);
 const ref={sessionId:reference.legacySessionId,logicalSessionId:reference.logicalSessionId,bindingId:reference.activeBinding.bindingId,routingVersion:reference.routingVersion,providerId:provider};
 f.output({kind:'discussion',reply:'两个独立模块已完成',items:[],progressUpdates:[...children.map(child=>({workerSessionId:child.id,summary:'业务结果已检查',outcome:'ready'})),{workerSessionId:unfinished.id,summary:'尚有实现工作',outcome:'needs_work'}]});
 f.turns.resolveReference=id=>id===ref.logicalSessionId||id===ref.sessionId?ref:f.reference();
 await f.turns.send(ref,'检查停止的子任务',{source:{type:'mailbox_event'}});await nextTick();
 assert.deepEqual(started,[]);
 assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM coordination_shadow_reclamation WHERE phase='delivery'").n,0);
 assert.equal(f.store.listAgentTasksForSession(f.source.sessionId).length,0);
});

test('progress separates a failed summary handoff from previous completed child execution',async t=>{
 const f=await recoveryFixture(t),id=await f.finish('phase-previous');
 const row=(await f.coordinator.get(id)),project=f.store.getAgentTask(row.operation_id);
 (await f.coordinator.update(id,{status:'blocked',operation_id:null,error_code:'SHADOW_EXECUTION_FAILED',error_message:'影子处理失败',runtime_json:JSON.stringify({managementExecutorSessionId:(await f.shadow.forMain('session:parent')).shadow_session_id})}));
 const facts=(await f.coordinator.progress.facts((await f.coordinator.progress.batch(row.progress_batch_id))));
 assert.equal(facts[0].phase,'shadow');assert.equal(facts[0].previousExecutionStatus,'completed');
 (await f.coordinator.progress.refresh(row.progress_batch_id));
 const snapshot=(await f.coordinator.progress.latest(f.parent.id));assert.equal(snapshot.items[0].phase,'shadow');assert.equal(snapshot.items[0].state,'blocked');
 assert.equal(f.store.getAgentTask(project.operationId).status,'completed');
});

test('a current child approval wait is observed without completing or approving its execution',async t=>{
 const f=await recoveryFixture(t),id=await f.finish('approval-wait');
 const row=(await f.coordinator.get(id)),operation=f.store.getAgentTask(row.operation_id);
 f.store.updateAgentTask(operation.operationId,{status:'running'});
 f.store.db.run("UPDATE sessions SET status='blocked' WHERE id=?",[operation.sessionId]);
 (await f.coordinator.onRuntimeEvent('SessionApprovalRequested',{sessionId:operation.sessionId}));(await f.coordinator.flushReports());
 const current=(await f.coordinator.get(id));assert.equal(current.status,'waiting_input');assert.ok(current.report_message_id);
 assert.equal(f.store.getAgentTask(operation.operationId).status,'running');
 const message=f.store.selectOne('SELECT * FROM session_mailbox_messages WHERE message_id=?',[current.report_message_id]);
 assert.match(message.body,/execution_waiting_input/);assert.notEqual(message.recipient_session_id,'session:parent');
});


test("legacy cleanup of an empty child admits deletion without inventing a pending approval", async t => {
  const f = await restrictedFixture(t), child = f.child("Empty_child");
  const composition = createWorkerSessionExecutionComposition({ store: projectWorkspaceTestStore(f.store), projectService: f.projectService,
    inspectWorkerSessionWorktree: async () => ({ status: "none", worktree: null }), removeWorkerSessionDeletionWorktree: async () => ({}),
    sessionApplicationService: { deleteSessionForWorkerSessionDeletion: async () => ({ providerDeleted: true }) }, artifactService: {}, emitEvent() {},
    ensureWorkerSessionWorkspace: async () => ({}) });
  f.coordinator.deletion = composition.taskDeletionService;
  f.output({ kind: "cleanup", reply: "", items: [{ action: "delete", workerSessionId: child.id, title: "", text: "", agentId: "" }] });
  await f.application.sendMessage(f.source.sessionId, "回收空子任务", { idempotencyKey: "empty-cleanup" });
  assert.equal(f.terminals[0].status, "completed");
  const operation = f.store.selectOne("SELECT operation_id FROM session_deletion_operations WHERE worker_session_id=?", [child.id]);
  assert.ok(operation);
  await composition.taskDeletionService.inFlight.get(operation.operation_id);
  assert.equal((await composition.taskDeletionService.getOperation(operation.operation_id)).state, "succeeded");
  assert.equal((await composition.childTaskDiscardService.pendingNotices()).length, 0);
});

for(const provider of ['codex-app-server','claude-sdk','openclacky'])test(`${provider}: dispatch admission schedules final integrated work after the assigned items`,async t=>{
  const f=await restrictedFixture(t,provider);
  const checklists=new ExecutionChecklistService({store:f.store});
  f.turns.checklists=checklists;f.turns.readOnly.checklists=checklists;f.coordinator.progress.checklists=checklists;
  f.store.db.run("UPDATE logical_sessions SET legacy_session_id=? WHERE session_kind='worker' AND logical_session_id=?",[f.source.sessionId,f.parent.id]);
  const reference=f.reference(),output={...f.instruction(),verificationRequired:true};
  const plan=checklists.mutate(f.parent.id,{action:'create',operationId:'dispatch:implementation:execution-plan',expectedRevision:0,steps:[...output.items.map(item=>({text:item.title||item.text,condition:item.text})),{text:'集中集成验证与交付'}]},{model:true,logicalSessionId:'session:parent',ownerLogicalSessionId:'session:parent',instructionId:'dispatch:implementation',turnId:'dispatch:implementation',bindingId:reference.bindingId}).checklist;
  f.output(output);
  await f.application.sendMessage(f.source.sessionId,{text:'Implement',images:[]},{source:{type:'desktop'},idempotencyKey:'plan-implementation'});
  const saved=checklists.read(f.parent.id),batches=f.store.selectAll('SELECT * FROM execution_plan_batches WHERE plan_id=?',[saved.planId]);
  assert.notEqual(saved.planId,plan.planId);assert.equal(checklists.read(f.parent.id,{planId:plan.planId}).steps[0].assignment,undefined);
  assert.equal(batches.length,1);assert.ok(saved.steps[0].assignment.dispatchId);assert.equal(saved.steps[1].assignment,undefined);
  assert.deepEqual(saved.steps[1].dependsOnStepIds,[saved.steps[0].stepId]);
  assert.ok(saved.steps.every(step => !Object.hasOwn(step,"phase")));
  assert.throws(()=>checklists.mutate(f.parent.id,{action:'assign',planId:plan.planId,operationId:'foreign-dispatch',expectedRevision:plan.revision,
    itemId:plan.steps[0].stepId,dispatchId:saved.steps[0].assignment.dispatchId},{logicalSessionId:'session:parent'}),{code:'CHECKLIST_ASSIGNMENT_SCOPE_INVALID'});
  const implementationDispatch=(await f.coordinator.get(saved.steps[0].assignment.dispatchId));await f.coordinator.runDispatch(implementationDispatch.dispatch_id);
  const childId=(await f.coordinator.get(implementationDispatch.dispatch_id)).target_worker_session_id;
  checklists.mutate(f.parent.id,{action:'status',planId:saved.planId,operationId:'mark:impl',expectedRevision:saved.revision,itemId:saved.steps[0].stepId,status:'completed'},{logicalSessionId:'session:parent'});
  const childOp=(await f.coordinator.get(implementationDispatch.dispatch_id)).operation_id;
  f.store.updateAgentTask(childOp,{status:'completed'});
  f.store.db.run("UPDATE session_coordination_dispatches SET status='completed' WHERE dispatch_id=?",[implementationDispatch.dispatch_id]);
  const current=checklists.read(f.parent.id);checklists.repository.saveRuntime(current.planId,{...checklists.repository.runtime(current.planId),nextStepIds:[current.steps[1].stepId]});
  f.output({kind:'dispatch',reply:'Verify',items:[{action:'send',workerSessionId:childId,title:'',text:'Run final integrated checks',checklistBinding:{planId:saved.planId,stepId:saved.steps[1].stepId},agentId:f.role.agentId}],verificationRequired:true});
  await f.application.sendMessage(f.source.sessionId,{text:'Final verification',images:[]},{source:{type:'desktop',executionPlanId:saved.planId},idempotencyKey:'plan-verify'});
  const final=checklists.read(f.parent.id,{planId:saved.planId});
  assert.ok(final.steps[1].assignment?.dispatchId);assert.notEqual(final.steps[1].assignment.dispatchId,final.steps[0].assignment.dispatchId);
  assert.equal(f.store.getItems(f.source.sessionId).filter(i=>i.type==='coordinationProgress').length,1);
});

test('plan reports update in place instead of appending a summary for each stop',async t=>{
  const f=await recoveryFixture(t),checklists=new ExecutionChecklistService({store:f.store});
  f.shadow.checklists=checklists;f.shadow.progress=f.coordinator.progress;f.coordinator.progress.checklists=checklists;
  const main=f.store.getLogicalSession('session:parent'),shadowId=(await f.shadow.forMain('session:parent')).shadow_session_id;
  const plan=checklists.mutate(f.parent.id,{action:'create',operationId:'group:plan',expectedRevision:0,steps:[{text:'Implement'}]},
    {model:true,logicalSessionId:main.logicalSessionId,turnId:'group:turn',bindingId:main.activeBinding.bindingId}).checklist;
  const child=f.child('Grouped_child');checklists.mutate(f.parent.id,{action:'assign',planId:plan.planId,operationId:'group:assign',expectedRevision:plan.revision,itemId:plan.steps[0].stepId,workerSessionId:child.id},{logicalSessionId:'session:parent'});
  const first=(await f.shadow.publish({shadowId,turnId:'first-report',revision:0,planId:plan.planId,body:'Implementation in progress'}));
  const second=(await f.shadow.publish({shadowId,turnId:'next-report',revision:0,planId:plan.planId,body:'Implementation finished; final checks remain'}));
  assert.equal(first.report_id,second.report_id);assert.match(second.body,/final checks/);
  assert.equal(f.store.selectOne('SELECT COUNT(*) n FROM coordination_shadow_reports WHERE source_turn_id=?',[`summary-plan:${plan.planId}`]).n,1);
  const cards=f.store.getItems(f.source.sessionId).filter(i=>i.type==='coordinationProgress');assert.equal(cards.length,1);
  assert.match(cards[0].coordinationProgress.summary,/final checks/);
  assert.ok(!f.store.getSessionItem(f.source.sessionId,first.report_id));
});

for (const provider of ["codex-app-server","claude-sdk","openclacky"]) test(provider+": a revised plan can deliver its fresh review without authorizing an older report", async t => {
  const f=await shadowReviewTimeoutFixture(t,provider),checklists=new ExecutionChecklistService({store:f.store});
  f.shadow.checklists=checklists;
  const shadowId=f.reference.logicalSessionId,main=f.store.getLogicalSession("session:parent");
  const plan=checklists.mutate(f.parent.id,{action:"create",expectedRevision:0,operationId:"revised-report",steps:[{text:"Deliver reviewed results"}]},
    {logicalSessionId:main.logicalSessionId,turnId:"request",bindingId:main.activeBinding.bindingId}).checklist;
  const input={shadowId,planId:plan.planId,revision:0,turnId:"first",body:"Reviewed result"};
  const first=(await f.shadow.publish(input));
  (await f.shadow.revise(main.logicalSessionId));
  (await assert.rejects(async ()=>(await f.shadow.publish(input)),{code:"SHADOW_REQUIREMENT_CHANGED"}));
  const next=(await f.shadow.publish({...input,revision:1,turnId:"second"}));
  assert.notEqual(next.report_id,first.report_id);
  assert.equal(next.requirement_revision,1);
  const delivery={shadowId,workerSessionId:f.dispatch.target_worker_session_id,evidence:(await f.shadow.deliveryEvidence(f.dispatch.target_worker_session_id))};
  (await assert.rejects(async ()=>(await f.shadow.recordDelivery({...delivery,reportId:first.report_id})),{code:"SHADOW_REQUIREMENT_CHANGED"}));
  (await f.shadow.recordDelivery({...delivery,reportId:next.report_id}));
  assert.equal((await f.shadow.publish({...input,revision:1,turnId:"third",body:"Updated result"})).report_id,next.report_id);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM coordination_shadow_reports WHERE source_turn_id=?",["summary-plan:"+plan.planId]).n,1);
});

test("review recovery needs a newer revision and the exact failed inspection, never a needs-work verdict",async t=>{
  const f=await shadowReviewTimeoutFixture(t),ref=f.reference,rootTurnId="coordination:"+f.root.source.mailboxMessageId;
  const service=new ExecutionChecklistService({store:f.store});
  const ctx={model:true,logicalSessionId:f.parent.id,instructionId:"review",turnId:"original",bindingId:f.source.providerBindingId};
  const plan=service.mutate(f.parent.id,{action:"create",expectedRevision:0,operationId:"review:plan",steps:[{text:"implementation"}]},ctx).checklist;
  const saved={version:1,rootTurnId,rootBindingId:ref.bindingId,segment:0,workerSessionId:f.parent.id,projectId:f.project.id,
    logicalSessionId:ref.logicalSessionId,originalSource:f.root.source,message:f.root.text,
    readResults:[],pendingQueries:[],successfulReads:1,phase:"failed",failedWait:{planId:plan.planId,revision:plan.revision}};
  f.store.updateAgentTask(f.root.operationId,{status:"failed",targetTurnId:rootTurnId,source:{...f.root.source,coordinationContinuation:saved}});
  f.store.upsertSessionTurn({sessionId:ref.sessionId,bindingId:ref.bindingId,routingVersion:ref.routingVersion,turnId:rootTurnId,
    executionStatus:"failed",failure:{code:"CHECKLIST_INVALID_DEPENDENCY",message:"等待目标已失效"}});
  const mark=code=>f.store.db.run("UPDATE session_coordination_dispatches SET status='blocked',error_code=? WHERE dispatch_id=?",[code,f.dispatch.dispatch_id]);
  mark("CHILD_REVIEW_FAILED");
  assert.equal(await f.turns.recoverPendingShadowReviews(),0);
  service.mutate(f.parent.id,{action:"status",itemId:plan.steps[0].stepId,status:"inProgress",expectedRevision:plan.revision,
    planId:plan.planId,operationId:"change:review"},ctx);
  mark("CHILD_REVIEW_NEEDS_ACTION");
  assert.equal(await f.turns.recoverPendingShadowReviews(),0);
  mark("CHILD_REVIEW_FAILED");
  const queued=[];
  assert.equal(await f.turns.recoverPendingShadowReviews((_s,id)=>queued.push(id)),1);
  assert.equal(await f.turns.recoverPendingShadowReviews(),0);
  const retry=f.store.getAgentTask(queued[0]);
  assert.equal(retry.source.coordinationContinuation.originalSource.mailboxMessageId,f.root.source.mailboxMessageId);
  assert.equal((await f.coordinator.get(f.dispatch.dispatch_id)).status,"completed");
  assert.equal((await f.coordinator.listForParent(f.parent.id)).length,1);
  assert.deepEqual(f.delivered,[]);
});

test("an unconsumed revision failure rechecks current results once, without redispatching children",async t=>{
  const f=await shadowReviewTimeoutFixture(t),ref=f.reference,rootTurnId="coordination:"+f.root.source.mailboxMessageId;
  const saved={version:1,rootTurnId,rootBindingId:ref.bindingId,segment:0,workerSessionId:f.parent.id,projectId:f.project.id,
    logicalSessionId:ref.logicalSessionId,originalSource:f.root.source,message:f.root.text,
    readResults:[{stale:true}],pendingQueries:[],successfulReads:1,phase:"failed"};
  f.store.updateAgentTask(f.root.operationId,{status:"failed",targetTurnId:rootTurnId,source:{...f.root.source,coordinationContinuation:saved}});
  f.store.upsertSessionTurn({sessionId:ref.sessionId,bindingId:ref.bindingId,routingVersion:ref.routingVersion,turnId:rootTurnId,
    executionStatus:"failed",failure:{code:"SHADOW_REQUIREMENT_CHANGED",message:"SHADOW_REQUIREMENT_CHANGED"}});
  const queued=[];
  assert.equal((await f.turns.recoverPendingShadowReviews((_s,id)=>queued.push(id))),1);
  assert.equal((await f.turns.recoverPendingShadowReviews(()=>assert.fail("duplicate recovery"))),0);
  const before=(await f.coordinator.listForParent(f.parent.id)).length;
  await f.start(f.store.getAgentTask(queued[0]),input=>{
    const payload=JSON.parse(input.prompt);
    assert.deepEqual(payload.reviewWorkerSessionIds,[f.dispatch.target_worker_session_id]);
    assert.deepEqual(payload.readResults,[]);
    return {text:JSON.stringify({kind:"discussion",reply:"按当前需求重新核对",items:[],progressUpdates:[{workerSessionId:f.dispatch.target_worker_session_id,summary:"已复核",outcome:"needs_work"}]})};
  });
  assert.equal(f.store.getAgentTask(queued[0]).status,"completed");
  assert.equal((await f.coordinator.listForParent(f.parent.id)).length,before);
  assert.deepEqual(f.delivered,[]);
});

async function failDeliveryRevisionReview(f, { errorCode = "SHADOW_REVIEW_CHANGED" } = {}) {
  const operation = { ...f.operation, errorCode };
  f.store.db.run("UPDATE child_session_delivery_operations SET error_code=? WHERE operation_id=?", [errorCode,operation.operationId]);
  (await f.shadow.revise("session:parent"));
  const note = await f.shadow.deliveryBlocked(operation, f.mailbox);
  const mail = (await f.mailbox.raw(f.reference.logicalSessionId, note.messageId));
  const changed = () => { throw Object.assign(new Error("review revision changed"), { code:"SHADOW_REQUIREMENT_CHANGED" }); };
  await f.start(f.store.getAgentTask(mail.operation_id), changed);
  assert.equal(f.store.getAgentTask(mail.operation_id).status, "failed");
  return { mail, changed };
}

for (const provider of ["codex-app-server","claude-sdk","openclacky"]) {
  test(`a failed delivery revision review resumes its own blocked child exactly once (${provider})`, async t => {
    const f = await blockedMergeFixture(t, provider);
    const { mail } = await failDeliveryRevisionReview(f);
    const resumed = [];
    assert.equal((await f.turns.recoverPendingShadowReviews((_session,id) => resumed.push(id))), 1);
    assert.equal((await f.turns.recoverPendingShadowReviews(() => assert.fail("duplicate review"))), 0);
    const operation = f.store.getAgentTask(resumed[0]);
    assert.equal(operation.source.coordinationContinuation.originalSource.mailboxMessageId, mail.message_id);
    await f.start(operation, input => {
      const payload = JSON.parse(input.prompt);
      assert.deepEqual(payload.reviewWorkerSessionIds, [f.operation.workerSessionId]);
      assert.deepEqual(payload.readResults, []);
      assert.equal(payload.deliveryBlock.operationId, f.operation.operationId);
      return { text:JSON.stringify({kind:"discussion",reply:"已按当前需求核对原交付",items:[],
        progressUpdates:[{workerSessionId:f.operation.workerSessionId,summary:"复核完成",outcome:"ready"}]}) };
    });
    await nextTick();
    assert.deepEqual(f.delivered, [f.operation.workerSessionId]);
    assert.equal((await f.coordinator.listForParent(f.parent.id)).length, 1);
    assert.equal(f.store.selectOne(`SELECT report.requirement_revision FROM coordination_shadow_reclamation r
      JOIN coordination_shadow_reports report USING(report_id) WHERE r.worker_session_id=?`, [f.operation.workerSessionId]).requirement_revision, 1);
  });
}

test("delivery revision recovery defers to an outstanding review of the same child result", async t => {
  const f = await blockedMergeFixture(t);
  const { changed } = await failDeliveryRevisionReview(f);
  const original = (await f.mailbox.raw(f.reference.logicalSessionId, f.root.source.mailboxMessageId));
  const older = new Date(Date.parse(original.created_at) - 1).toISOString();
  f.store.db.run("UPDATE child_session_delivery_operations SET created_at=? WHERE operation_id=?", [older,f.operation.operationId]);
  f.store.db.run("UPDATE coordination_shadow_reclamation SET recovery_json=json_remove(recovery_json,'$.latestDispatchId') WHERE worker_session_id=?", [f.operation.workerSessionId]);
  await f.start(f.root, changed);
  const resumed = [];
  assert.equal((await f.turns.recoverPendingShadowReviews((_session,id) => resumed.push(id))), 1);
  assert.equal(f.store.getAgentTask(resumed[0]).source.coordinationContinuation.originalSource.mailboxMessageId, original.message_id);
  assert.equal((await f.turns.recoverPendingShadowReviews(() => assert.fail("duplicate alternate route"))), 0);
});

test("delivery revision recovery respects manual stop during planning and leaves the child untouched", async t => {
  const { recordManualChildStop } = await import("../src/application/manualChildStop.mjs");
  const f = await blockedMergeFixture(t);
  await failDeliveryRevisionReview(f);
  const resumed = [];
  assert.equal((await f.turns.recoverPendingShadowReviews((_session,id) => resumed.push(id))), 1);
  await f.start(f.store.getAgentTask(resumed[0]), () => {
    const project = f.store.getAgentTask(f.dispatch.operation_id);
    assert.equal(recordManualChildStop(f.store, project.sessionId, project.targetTurnId, {type:"remote-client"}), true);
    return {text:JSON.stringify({kind:"discussion",reply:"已核对",items:[],
      progressUpdates:[{workerSessionId:f.operation.workerSessionId,summary:"可交付",outcome:"ready"}]})};
  });
  await nextTick();
  assert.deepEqual(f.delivered, []);
  assert.equal((await f.coordinator.listForParent(f.parent.id)).length, 1);
});

test("delivery revision recovery does not replay paused Git work or superseded deliveries", async t => {
  const f = await blockedMergeFixture(t);
  await failDeliveryRevisionReview(f, { errorCode:"CHILD_DELIVERY_GIT_PAUSED" });
  assert.equal((await f.turns.recoverPendingShadowReviews(() => assert.fail("original Git work must stay paused"))), 0);
  await failDeliveryRevisionReview(f);
  f.store.db.run("UPDATE child_session_delivery_operations SET state='superseded' WHERE operation_id=?", [f.operation.operationId]);
  assert.equal((await f.turns.recoverPendingShadowReviews(() => assert.fail("retired delivery"))), 0);
});

test("delivery revision recovery leaves a newer child instruction in control", async t => {
  const f = await blockedMergeFixture(t);
  await failDeliveryRevisionReview(f);
  const next = (await f.coordinator.acceptDispatch(f.source, {items:[{action:"send",
    workerSessionId:f.operation.workerSessionId,text:"按新要求更新",idempotencyKey:"newer-than-delivery"}]}));
  assert.ok(next.accepted,JSON.stringify(next.dispatches));
  assert.equal((await f.turns.recoverPendingShadowReviews(() => assert.fail("old review"))), 0);
  assert.deepEqual(f.delivered, []);
});

test('summary recovery moves the exact unstarted checklist operation and updates its responsible Session',async t=>{
  const f=await recoveryFixture(t),checklists=new ExecutionChecklistService({store:f.store});
  const continuation=new ExecutionChecklistContinuationService({store:projectWorkspaceTestStore(f.store),checklists,mailbox:f.mailbox,coordinator:f.coordinator});
  f.shadow.continuations=continuation;
  const main=f.store.getLogicalSession('session:parent');
  const plan=checklists.mutate(f.parent.id,{action:'create',operationId:'recover:plan',expectedRevision:0,steps:[{text:'Implement'}]},
    {model:true,logicalSessionId:main.logicalSessionId,turnId:'recover:turn',bindingId:main.activeBinding.bindingId}).checklist;
  await continuation.reconcile(plan.planId);
  const before=checklists.repository.runtime(plan.planId),op=f.store.getAgentTask(before.operationId);
  assert.equal(op.sessionId,f.store.getLogicalSession(f.original.shadow_session_id).legacySessionId);
  (await f.remove());await f.shadow.requestRecovery('session:parent');
  const target=(await f.shadow.resolveRecipient('session:parent'));(await f.shadow.reconcileMailbox(f.mailbox,'session:parent'));
  assert.notEqual(target.sessionId,f.original.shadow_session_id);
  assert.equal(checklists.repository.runtime(plan.planId).operationId,before.operationId);
  assert.equal(checklists.repository.runtime(plan.planId).responsibleSessionId,target.sessionId);
  assert.equal(f.store.getAgentTask(before.operationId).sessionId,f.store.getLogicalSession(target.sessionId).legacySessionId);
});

for(const provider of ['codex-app-server','claude-sdk','openclacky'])test(`${provider}: repeated child inspections wait on the already-presented question without generating another request`,async t=>{
 const f=await recoveryFixture(t,provider),checklists=new ExecutionChecklistService({store:f.store});
 const continuations=new ExecutionChecklistContinuationService({store:projectWorkspaceTestStore(f.store),checklists,mailbox:f.mailbox,coordinator:f.coordinator});
 const decisions=new CoordinationDecisionService({store:projectWorkspaceTestStore(f.store),shadow:f.shadow,mailbox:f.mailbox,continuations});f.shadow.decisions=decisions;
 const main=f.store.getLogicalSession('session:parent'),route=f.store.getLogicalSession(f.original.shadow_session_id);
 const plan=checklists.mutate(f.parent.id,{action:'create',operationId:'source:plan',expectedRevision:0,steps:[{text:'Apply approved configuration'}]},
 {model:true,logicalSessionId:main.logicalSessionId,instructionId:'source:instruction',turnId:'source:turn',bindingId:main.activeBinding.bindingId}).checklist;
 const decision=(await decisions.propose({mainId:main.logicalSessionId,shadowId:route.logicalSessionId,planId:plan.planId},
 {category:'authorization',question:'Choose the approved configuration values?',topicKey:'snapshot-policy',stepIds:[plan.steps[0].stepId]}));
 let calls=0;
 const reference={sessionId:route.legacySessionId,logicalSessionId:route.logicalSessionId,bindingId:route.activeBinding.bindingId,routingVersion:route.routingVersion,providerId:provider};
 const turns=new CoordinationTurnService({store:projectWorkspaceTestStore(f.store),dispatch:f.coordinator,checklists,continuations,resolveReference:()=>reference,
 registry:{supports:()=>true,get:()=>({descriptor:{metadata:{backgroundExecutionPolicies:['no-tools']}}})},
 planner:{run:async input=>{
   calls++;const payload=JSON.parse(input.prompt);assert.equal(payload.pendingDecisions[0].id,decision.id);assert.equal(payload.pendingDecisions[0].alreadyPresented,true);
   assert.equal(payload.decisionProtocol.pendingMeans,'already_presented_waiting_user');assert.equal(input.outputSchema.properties.decision,undefined);
   return {text:JSON.stringify({kind:'discussion',reply:'',items:[],continuationPlans:[{stepId:plan.steps[0].stepId,action:'wait',resourceKind:'decision',resourceId:decision.id,dependencyPlanId:null,workerSessionId:f.parent.id}]})};
 }}});
 for(let i=0;i<2;i++){
  await turns.send(reference,'Review stopped child result',{idempotencyKey:`source:inspection:${i}`,source:{type:'mailbox_event',coordinationPurpose:'shadow_report',executionPlanId:plan.planId}});
  assert.equal(f.store.getSessionTurn(reference.sessionId,reference.bindingId,`coordination:source:inspection:${i}`).execution_status,'completed');
 }
 assert.equal(calls,2);
 assert.deepEqual((await decisions.pending(main.logicalSessionId)).map(item=>[item.id,item.revision]),[[decision.id,decision.revision]]);
 assert.equal(f.store.selectOne('SELECT COUNT(*) n FROM coordination_decisions WHERE main_session_id=?',[main.logicalSessionId]).n,1);
 assert.equal(checklists.repository.waits(plan.planId)[0].resourceId,decision.id);
 assert.equal(f.store.getItems(f.source.sessionId).filter(i=>i.type==='userInput').length,1);
 assert.equal(f.store.selectOne('SELECT COUNT(*) n FROM coordination_shadow_reports').n,0);
 const bad={...(await decisions.get(decision.id)),mainId:'logical:unrelated'};
 f.store.db.run('UPDATE coordination_decisions SET body_json=? WHERE decision_id=?',[JSON.stringify(bad),decision.id]);
 await turns.send(reference,'Reject an out-of-scope question',{idempotencyKey:'source:invalid-question',source:{type:'mailbox_event',coordinationPurpose:'shadow_report',executionPlanId:plan.planId}});
 const failed=f.store.getSessionTurn(reference.sessionId,reference.bindingId,'coordination:source:invalid-question');
 assert.equal(failed.execution_status,'failed');assert.equal(JSON.parse(failed.failure_json).code,'CHECKLIST_INVALID_DEPENDENCY');
});

function coordinationEventView(store){
  const transient=[];
  return new Proxy(transient,{get(target,key){
    if(key==='push')return value=>target.push({...value,createdAt:new Date().toISOString()});
    const durable=store.selectAll("SELECT payload_json FROM event_outbox WHERE topic='product-events' ORDER BY rowid").map(row=>{const item=JSON.parse(row.payload_json);return {...item,scope:item.options};});
    const values=[...durable,...target].sort((a,b)=>String(a.createdAt).localeCompare(String(b.createdAt)));
    const value=Reflect.get(values,key);return typeof value==='function'?value.bind(values):value;
  }});
}
function coordinationTerminalView(store){
  return new Proxy([],{get(_target,key){const values=store.selectAll("SELECT payload_json FROM event_outbox WHERE topic='coordination-effects:v1' AND event_type='coordination.turn_terminal' ORDER BY rowid").map(row=>JSON.parse(row.payload_json).input);const value=Reflect.get(values,key);return typeof value==='function'?value.bind(values):value;}});
}

test("seven formal reclamation requests create host operations without a summary and expose individual receipt states", async t => {
  const f = await recoveryFixture(t);
  const children = Array.from({length:7}, (_, i) => f.child(`Reclaim_${i}`));
  for (const [i, child] of children.entries()) f.open(`reclaim_child_${i}`,child.id);
  const originalChild = f.store.getWorkerSession(children[0].id);
  historyItem(f,originalChild.legacy_session_id,"preserved-child-result","Completed original assignment");
  const failed = f.store.enqueueAgentTask({operationId:"failed-legacy-reclaim",sessionId:originalChild.legacy_session_id,
    agentId:f.role.agentId,kind:"user",priority:50,text:"recover",source:{type:"mailbox_event",deliveryId:"missing-legacy-delivery"}});
  f.store.updateAgentTask(failed.operationId,{status:"failed",source:{...failed.source,dispatchBlock:{code:"MESSAGE_DELIVERY_NOT_FOUND"}}});
  f.store.db.run(`INSERT INTO session_coordination_dispatches
    (dispatch_id,source_session_id,parent_worker_session_id,source_role_id,idempotency_key,request_json,runtime_json,mode_at_admission,target_worker_session_id,operation_id,status,created_at,updated_at)
    VALUES('dispatch:failed-legacy','session:parent',?,?,'old-reclaim','{"action":"send"}','{}',1,?,?,'queued',?,?)`,
    [f.parent.id,f.role.agentId,originalChild.id,failed.operationId,new Date().toISOString(),new Date().toISOString()]);
  const submit = prefix => f.coordinator.acceptDispatch(f.source,{items:children.map(child=>({
    action:"request_reclamation", workerSessionId:child.id, text:"回收", idempotencyKey:prefix+child.id
  }))});
  const batch = await submit("first-");
  for (const accepted of batch.dispatches) {
    await f.coordinator.runDispatch(accepted.dispatchId);
    const row = await f.coordinator.get(accepted.dispatchId);
    assert.equal(row.mailbox_message_id,null);
    assert.ok(accepted.reclamation.operationId);
    assert.equal(accepted.reclamation.state,"queued");
    assert.equal(row.operation_id,null);
  }
  const {assertChildDeliveryAuthority} = await import('../src/store/childTaskDeliveryDomainCommands.mjs');
  f.store.db.run("UPDATE agent_operations SET execution_evidence_json=? WHERE operation_id=?", [
    JSON.stringify({manualChildStop:{actor:'user',occurredAt:new Date().toISOString()}}),failed.operationId]);
  const pausedId = batch.dispatches[0].reclamation.operationId;
  const store=projectWorkspaceTestStore(f.store);
  const continuation=new ExecutionChecklistContinuationService({store,checklists:new ExecutionChecklistService({store:f.store}),mailbox:f.mailbox});
  const wait={kind:"dispatch",resourceId:batch.dispatches[0].dispatchId};
  assert.equal(await continuation.resolveWait(wait),false,"successful handoff is not completed reclamation");
  f.store.db.run("UPDATE child_session_delivery_operations SET state='waiting',error_code='CHILD_PAUSED_BY_USER' WHERE operation_id=?",[pausedId]);
  assert.equal(assertChildDeliveryAuthority(f.store,pausedId).workerSessionId,originalChild.id);
  f.store.db.run("UPDATE child_session_delivery_operations SET state='queued',error_code=NULL WHERE operation_id=?",[pausedId]);
  assert.deepEqual(await f.shadow.deliveryEvidence(originalChild.id),["preserved-child-result"]);
  const duplicate = await submit("second-");
  assert.deepEqual(duplicate.dispatches.map(d=>d.dispatchId),batch.dispatches.map(d=>d.dispatchId));
  const snapshot = await f.coordinator.progress.refresh(batch.batchId);
  assert.equal(snapshot.reclamationRequested,true);
  assert.equal(snapshot.counts.queued,7);
  assert.equal(snapshot.hasMore,true);
  f.store.db.run("UPDATE child_session_delivery_operations SET state='blocked',error_code='GIT_OPERATION_IN_PROGRESS',error_message='Git 操作未结束' WHERE operation_id=?",[batch.dispatches[0].reclamation.operationId]);
  const blocked = await f.coordinator.progress.refresh(batch.batchId);
  assert.equal(blocked.counts.blocked,1);
  assert.equal(blocked.counts.queued,6);
  assert.equal(blocked.items[0].reason,"Git 操作未结束");
  assert.deepEqual(f.store.hierarchySummaries([f.parent.id]).get(f.parent.id).reclamationBatch,{completed:0,total:7});
  f.store.db.run("UPDATE child_reclamation_receipts SET completed_at='test' WHERE operation_id=?",[pausedId]);
  assert.equal(await continuation.resolveWait(wait),false);
  const previous=f.store.selectOne("SELECT phase FROM child_reclamation_receipts WHERE operation_id=?",[pausedId]);
  f.store.db.run("UPDATE child_reclamation_receipts SET phase='completed' WHERE operation_id=?",[pausedId]);
  assert.equal(await continuation.resolveWait(wait),true);
  f.store.db.run("UPDATE child_reclamation_receipts SET phase=? WHERE operation_id=?",[previous.phase,pausedId]);
  assert.deepEqual(f.store.hierarchySummaries([f.parent.id]).get(f.parent.id).reclamationBatch,{completed:1,total:7});
  f.store.db.run("UPDATE child_reclamation_receipts SET completed_at=NULL WHERE operation_id=?",[pausedId]);
  const active=()=>f.store.selectAll("SELECT * FROM child_progress_attention WHERE owner_id=?",[batch.dispatches[0].reclamation.operationId]);
  assert.deepEqual(active(),[]);
  const notice="child-attention:old-host-blocker";
  f.store.db.run("INSERT INTO child_progress_attention(owner_id,session_id,reason,state,notice_id,title,occurred_at) VALUES(?,?,?,'blocked',?,?,?)",
    [batch.dispatches[0].reclamation.operationId,f.source.sessionId,"Git 操作未结束",notice,"test",new Date().toISOString()]);
  await f.coordinator.progress.refresh(batch.batchId);
  assert.deepEqual(active(),[]);
  f.store.db.run("UPDATE child_session_delivery_operations SET state='queued',error_code=NULL,error_message=NULL WHERE operation_id=?",[batch.dispatches[0].reclamation.operationId]);
  await f.coordinator.progress.refresh(batch.batchId);
  assert.deepEqual(active(),[]);
  const notices=await projectWorkspaceTestStore(f.store).readChildDiscardNotices();
  assert.ok(notices.some(entry=>entry.id===notice && entry.resolved===true));

});

for(const provider of ["codex-app-server","claude-sdk"])test(`host closeout consumes a scoped final result without a model review (${provider})`,async t=>{
  const f=await fixture(t,provider);
  const batch=await f.coordinator.acceptDispatch(f.source,{items:[{...f.item('automatic'),closeoutMode:'host_on_result'}]});
  const id=batch.dispatches[0].dispatchId;
  await f.coordinator.runDispatch(id);
  const row=await f.coordinator.get(id);
  const project=f.store.updateAgentTask(row.operation_id,{status:'completed',targetTurnId:'turn:automatic'});
  historyItem(f,project.sessionId,'automatic','Completed scoped output');
  await f.coordinator.update(id,{status:'completed'});
  await f.coordinator.flushReports();
  const receipt=f.store.selectOne('SELECT * FROM child_reclamation_receipts WHERE worker_session_id=?',[row.target_worker_session_id]);
  assert.ok(receipt?.operation_id);
  const followUp={action:"send",workerSessionId:row.target_worker_session_id,text:"Follow up",idempotencyKey:"late-send"};
  const rejected=await f.coordinator.acceptDispatch(f.source,{items:[followUp]});
  const [late]=rejected.dispatches;
  assert.equal(late.errorCode,"CHILD_RECLAMATION_IN_PROGRESS");
  assert.equal(late.mailboxMessageId,null);
  assert.equal(late.deliveryId,null);
  assert.equal((await f.coordinator.retryDispatch(f.source,late.dispatchId)).retryAction,"inspect_delivery");
  assert.equal(late.reclamation.operationId,receipt.operation_id);
  assert.equal((await f.coordinator.acceptDispatch(f.source,{items:[followUp]})).dispatches[0].dispatchId,late.dispatchId);
  const port=projectWorkspaceTestStore(f.store);
  const claimed=await port.command("childDeliveryClaimOperation",[await port.query("childDeliveryGetOperation",[receipt.operation_id])]);
  assert.equal((await port.query("childDeliveryAssertAuthority",[claimed.operationId])).operationId,receipt.operation_id);
  assert.equal(receipt.dispatch_id,id);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM coordination_shadow_reports").n,0);
});

test("follow-up work retains automatic host closeout until explicitly changed", async t => {
  const f = await fixture(t);
  const first = await f.coordinator.acceptDispatch(f.source,{items:[{...f.item("inherit"),closeoutMode:"host_on_result"}]});
  const id = first.dispatches[0].dispatchId;
  await f.coordinator.runDispatch(id);
  const child = (await f.coordinator.get(id)).target_worker_session_id;
  const send = async (key, policy = {}) => {
    const result = await f.coordinator.acceptDispatch(f.source, {items:[{action:"send",workerSessionId:child,
      text:"Amend implementation",idempotencyKey:key,...policy}]});
    return f.coordinator.get(result.dispatches[0].dispatchId);
  };
  await send("amend");
  const enabled=()=>f.store.selectOne("SELECT auto_reclaim_on_completion AS enabled FROM logical_sessions WHERE session_kind='worker' AND logical_session_id=?",[child]).enabled;
  assert.equal(enabled(),1);
  await assert.rejects(send("invalid",{closeoutMode:"host_on_result"}));
  await f.coordinator.setAutoReclaim(f.source,{workerSessionId:child,enabled:false,requestKey:"turn-off"});
  await send("manual-amend");
  assert.equal(enabled(),0);
  const batch=await f.coordinator.reclaimAll(f.source,{requestKey:"all-once"});
  assert.ok(batch.targets.includes(child));
  assert.deepEqual(await f.coordinator.reclaimAll(f.source,{requestKey:"all-once"}),batch);
});

test("host resumes a reported final amendment using the child setting",async t=>{
  const f=await fixture(t);
  const batch=await f.coordinator.acceptDispatch(f.source,{items:[{...f.item("reported"),closeoutMode:"host_on_result"}]});
  const first=batch.dispatches[0].dispatchId;
  await f.coordinator.runDispatch(first);
  const child=(await f.coordinator.get(first)).target_worker_session_id;
  const next=await f.coordinator.acceptDispatch(f.source,{items:[{action:"send",workerSessionId:child,text:"Continue",idempotencyKey:"amend-before-finish"}]});
  const id=next.dispatches[0].dispatchId;
  await f.coordinator.runDispatch(id);
  const row=await f.coordinator.get(id);
  const work=f.store.updateAgentTask(row.operation_id,{status:"completed",targetTurnId:"turn:reported"});
  historyItem(f,work.sessionId,"reported","Completed amendment");
  await f.coordinator.update(id,{status:"completed",report_message_id:"mailbox:already-reported"});
  await f.coordinator.update(first,{status:"running"});
  await f.coordinator.flushReports();
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM child_reclamation_receipts WHERE worker_session_id=?",[child]).n,0);
  await f.coordinator.update(first,{status:"completed"});
  await f.coordinator.flushReports();
  await f.coordinator.flushReports();
  assert.equal(f.store.selectOne("SELECT dispatch_id FROM child_reclamation_receipts WHERE worker_session_id=?",[child])?.dispatch_id,id);
});

test("coordination plan sets the child policy and reclaims the complete host-enumerated batch",async t=>{
  const f=await restrictedFixture(t);
  const first=f.child("First"),second=f.child("Second");
  f.output({kind:"set_auto_reclaim",reply:"",items:[{action:"enable_auto_reclaim",workerSessionId:first.id,title:"",text:"",agentId:"",evidence:null}]});
  await f.application.sendMessage(f.source.sessionId,"开启第一个子任务的自动回收",{idempotencyKey:"enable-first"});
  assert.equal(f.store.selectOne("SELECT auto_reclaim_on_completion AS enabled FROM logical_sessions WHERE session_kind='worker' AND logical_session_id=?",[first.id]).enabled,1);
  f.output({kind:"reclaim_all",reply:"",items:[]});
  await f.application.sendMessage(f.source.sessionId,"回收全部子任务",{idempotencyKey:"reclaim-all"});
  const receipts=f.store.selectAll("SELECT worker_session_id FROM child_reclamation_receipts WHERE parent_worker_session_id=?",[f.parent.id]);
  assert.deepEqual(receipts.map(row=>row.worker_session_id).sort(),[first.id,second.id].sort());
});

test("an unattempted delivery rejected by reclamation settles live and after migration",async t=>{
  const f=await fixture(t);
  const batch=await f.coordinator.acceptDispatch(f.source,{items:[f.item("rejected-mail")]});
  const id=batch.dispatches[0].dispatchId;
  await f.coordinator.runDispatch(id);
  const row=await f.coordinator.get(id);
  const work=f.store.getAgentTask(row.operation_id);
  const messageId=work.source.messageId ?? work.operationId;
  const delivery=f.store.getMessageDeliveryForMessage(messageId);
  assert.ok(delivery);
  f.store.updateAgentTask(work.operationId,{status:"failed",lastError:"Reclamation took ownership",
    source:{...work.source,dispatchBlock:{kind:"rejected",code:"CHILD_RECLAMATION_IN_PROGRESS"}}});
  assert.equal(f.store.getMessageDeliveryForMessage(messageId).status,"failed");
  f.store.db.run("UPDATE message_deliveries SET status='queued' WHERE message_id=?",[messageId]);
  f.store.db.run("DELETE FROM data_migrations WHERE migration_id='task-auto-reclaim-and-rejected-mail-v1'");
  prepareLegacySchemaFixture(f.store.db);
  f.store.db.run("PRAGMA user_version=6");
  assert.equal(f.store.migrate(),true);
  assert.equal(f.store.getMessageDeliveryForMessage(messageId).status,"failed");
});

test("history preview is read-only and reconciles only a still-authorized original request",async t=>{
  const f=await fixture(t);
  const child=f.child('HistoryChild'),other=f.child('OrdinaryChild');
  const store=projectWorkspaceTestStore(f.store);
  const now=new Date().toISOString();
  for(const [id,task,action] of [['dispatch:history',child,'request_reclamation'],['dispatch:ordinary',other,'send'],['dispatch:later',child,'send']]){
    f.store.db.run(`INSERT INTO session_coordination_dispatches(dispatch_id,source_session_id,parent_worker_session_id,source_role_id,
      idempotency_key,request_json,runtime_json,mode_at_admission,target_worker_session_id,status,created_at,updated_at)
      VALUES(?,'session:parent',?,?,?,?, '{}',0,?,'completed',?,?)`,[id,f.parent.id,f.role.agentId,id,JSON.stringify({action}),task.id,now,now]);
  }
  const before=await store.query('previewChildReclamationHistory',[f.parent.id,'']);
  assert.equal(before.items.find(row=>row.workerSessionId===child.id).disposition,'request_only');
  assert.equal(f.store.selectOne('SELECT count(*) n FROM child_reclamation_receipts').n,0);
  const run=()=>store.command('reconcileChildReclamationHistory',[f.parent.id,['dispatch:history','dispatch:ordinary'],{type:'user',id:'user:local-macos'}]);
  assert.deepEqual((await run()).results.map(row=>row.handled),[true,false]);
  await run();
  assert.equal(f.store.selectOne('SELECT count(*) n FROM child_reclamation_receipts').n,1);
});

test("a failed opt-in review can be retried on its original child without resending development work",async t=>{
  const f=await shadowReviewTimeoutFixture(t);
  const first=await f.start(f.root,f.timeout);
  const resumed=f.store.getAgentTask(first.continuation.operationId);
  await f.start(resumed,f.timeout);
  const port=projectWorkspaceTestStore(f.store);
  const status=await port.query('readChildDeliveryWorkerSessionStatus',[f.dispatch.target_worker_session_id]);
  assert.equal(status.retryReviewId,f.dispatch.dispatch_id);
  await port.command('retryChildModelReview',[status.workerSessionId,status.retryReviewId,{type:'user',id:'user:local-macos'}]);
  await f.coordinator.flushReports();
  const row=await f.coordinator.get(status.retryReviewId);
  assert.equal(row.operation_id,f.dispatch.operation_id);
  assert.notEqual(row.report_message_id,f.dispatch.report_message_id);
  assert.ok(row.report_message_id);
});

test("ancestor reclamation binds the original Session and the immediate delivery parent",async t=>{
  const f=await fixture(t), middle=f.child("Existing_middle");
  const leaf=f.child("Existing_leaf");
  f.store.db.run("UPDATE logical_sessions SET parent_logical_session_id=? WHERE logical_session_id=?",[middle.id,leaf.id]);
  const receipt=await f.coordinator.acceptDispatch(f.source,{items:[{action:"request_reclamation",workerSessionId:leaf.id,text:"回收这个历史后代任务",idempotencyKey:"ancestor-reclaim"}]});
  assert.equal(receipt.accepted,true);
  const row=f.store.selectOne("SELECT * FROM child_reclamation_receipts WHERE worker_session_id=?",[leaf.id]);
  assert.equal(row.parent_worker_session_id,middle.id);
  assert.equal(row.session_id,"session:parent");
});

for (const provider of ["codex-app-server","claude-sdk","openclacky"]) test(`failed delivery reopens the same child and retires every old reclamation callback (${provider})`,async t=>{
  const f=await fixture(t,provider);
  const child=f.child("rework");
  f.open("rework",child.id,{status:"idle"});
  const reclaim={action:"request_reclamation",workerSessionId:child.id,text:"close",idempotencyKey:"close-1"};
  const close=async item=>(await f.coordinator.acceptDispatch(f.source,{items:[item]})).dispatches[0];
  const first=await close(reclaim);
  const id=first.reclamation.operationId, port=projectWorkspaceTestStore(f.store);
  f.store.db.run("UPDATE child_session_delivery_operations SET state='blocked',error_code='CHILD_DELIVERY_GIT_PAUSED' WHERE operation_id=?",[id]);
  const old=await port.query("childDeliveryGetOperation",[id]);
  const follow={action:"send",workerSessionId:child.id,text:"fix the test",idempotencyKey:"rework"};
  const [sent,again]=await Promise.all([close(follow),close(follow)]);
  assert.equal(sent.targetWorkerSessionId,child.id);
  assert.ok(sent.mailboxMessageId);
  assert.equal(sent.mailboxMessageId,again.mailboxMessageId);
  assert.equal((await close(reclaim)).status,"cancelled");
  assert.equal((await port.command("childDeliveryAdvance",[old,{state:"completed",phase:"completed"}])).state,"superseded");
  assert.equal(await port.query("childDeliveryAuthorizesCleanup",[child.id,id]),false);
  await f.coordinator.recover();
  assert.equal(f.store.selectOne("SELECT 1 FROM child_reclamation_receipts WHERE worker_session_id=?",[child.id]),null);
  assert.equal(f.store.selectOne("SELECT count(*) n FROM session_mailbox_messages WHERE source_id=?",[sent.dispatchId]).n,1);
  assert.ok(f.store.getSession(child.id));
  const next=await close({...reclaim,idempotencyKey:"close-2"});
  assert.notEqual(next.reclamation.operationId,id);
  assert.equal(next.reclamation.state,"queued");
});

test("a pending rework follows delivery state and never wakes on an unrelated workspace",async t=>{
  const f=await fixture(t);
  const child=f.child("handoff");
  f.open("handoff",child.id,{status:"idle"});
  const request=async(action,key)=>(await f.coordinator.acceptDispatch(f.source,{items:[
    {action,workerSessionId:child.id,text:key,idempotencyKey:key}]})).dispatches[0];
  const close=await request("request_reclamation","handoff");
  const late=await request("send","fix");
  assert.equal(late.status,"waiting_dispatch");
  assert.notEqual(late.delivered,false);
  f.store.db.run("UPDATE child_session_delivery_operations SET state='blocked',error_code='GIT_OPERATION_IN_PROGRESS' WHERE operation_id=?",[close.reclamation.operationId]);
  await f.coordinator.onRuntimeEvent("GitWorktreeChanged",{worktreeId:"other"});
  assert.equal((await f.coordinator.get(late.dispatchId)).status,"waiting_dispatch");
  const signal=()=>f.coordinator.onRuntimeEvent("WorkerSessionChanged",{action:"child-delivery-state",entity:{id:child.id}});
  await Promise.all([signal(),signal()]);
  assert.equal((await f.coordinator.get(late.dispatchId)).status,"queued");
  assert.equal(f.store.selectOne("SELECT count(*) n FROM session_mailbox_messages WHERE source_id=?",[late.dispatchId]).n,1);
});

test("irreversible cleanup reuses only a matching idle sibling and keeps the original key",async t=>{
  const f=await fixture(t);
  const gone=f.child("same-work"),idle=f.child("same-work");
  f.open("unavailable",gone.id,{status:"idle",title:"same-work"});
  f.open("matching",idle.id,{status:"idle",title:"same-work"});
  f.store.db.run("UPDATE logical_sessions SET deletion_status='deleting' WHERE session_kind='worker' AND logical_session_id=?",[gone.id]);
  const item={action:"send",workerSessionId:gone.id,text:"finish",idempotencyKey:"replacement"};
  const r=(await f.coordinator.acceptDispatch(f.source,{items:[item]})).dispatches[0];
  await f.coordinator.runDispatch(r.dispatchId);
  const actual=await f.coordinator.get(r.dispatchId);
  assert.equal(actual.target_worker_session_id,idle.id);
  assert.equal(actual.status,"queued");
  assert.equal(f.starts.length,0);
  assert.equal((await f.coordinator.acceptDispatch(f.source,{items:[item]})).dispatches[0].deliveryId,actual.operation_id);
  await assert.rejects(f.coordinator.acceptDispatch(f.source,{items:[{...item,text:"different"}]}),{code:"IDEMPOTENCY_CONFLICT"});
});

for (const uncertain of [false,true]) test(`mailbox reassignment needs positive proof of non-delivery (uncertain=${uncertain})`,async t=>{
  const f=await fixture(t);
  const batch=await f.coordinator.acceptDispatch(f.source,{items:[{...f.item("rejected"),closeoutMode:"model_review",reviewCriteria:"verify tests"}]});
  const id=batch.dispatches[0].dispatchId;
  await f.coordinator.runDispatch(id);
  const row=await f.coordinator.get(id);
  const work=f.store.getAgentTask(row.operation_id);
  f.store.db.run("UPDATE logical_sessions SET deletion_status='deleting' WHERE session_kind='worker' AND logical_session_id=?",[row.target_worker_session_id]);
  const failed=f.store.updateAgentTask(work.operationId,{status:"failed",
    source:{...work.source,mailboxDispatchAttempted:uncertain,dispatchBlock:{kind:"rejected",code:"CHILD_RECLAMATION_IN_PROGRESS"}}});
  if (uncertain) f.store.db.run("UPDATE message_deliveries SET attempt_count=1 WHERE message_id=?",[work.operationId]);
  await f.coordinator.onRuntimeEvent("AgentWorkFailed",{task:failed});
  await f.coordinator.onRuntimeEvent("AgentWorkFailed",{task:failed});
  await f.coordinator.runDispatch(id);
  const after=await f.coordinator.get(id);
  assert.equal(f.starts.length,uncertain?1:2,JSON.stringify([after.status,after.error_code]));
  assert.equal(after.target_worker_session_id===row.target_worker_session_id,uncertain);
  assert.equal(after.operation_id===work.operationId,uncertain);
  assert.equal(JSON.parse(after.request_json).reviewCriteria,"verify tests");
  if (!uncertain) {
    assert.equal(f.store.selectOne("SELECT disposition FROM session_mailbox_messages WHERE message_id=?",[row.mailbox_message_id]).disposition,"ignored");
    assert.equal(after.status,"queued",after.error_message);
  }
});

test("workspace wait is scoped, is rearmed on restart and honors manual pause",async t=>{
  const f=await fixture(t);
  const id=(await f.coordinator.acceptDispatch(f.source,{items:[f.item("held")]})).dispatches[0].dispatchId;
  await f.coordinator.update(id,{status:"waiting_workspace",error_code:"TASK_HIERARCHY_BUSY"});
  await f.coordinator.onRuntimeEvent("WorktreeIntegrationJobChanged",{job:{repositoryId:"other",status:"completed"}});
  assert.equal((await f.coordinator.get(id)).status,"waiting_workspace");
  await f.coordinator.recover();
  await f.drainEffects();
  assert.equal(f.starts.length,1);
  const child=(await f.coordinator.get(id)).target_worker_session_id;
  f.store.db.run(`INSERT INTO agent_operations(operation_id,agent_id,session_id,kind,priority,text,status,created_at,updated_at,execution_evidence_json)
    VALUES ('op:user-hold',?,?,'user',0,'','cancelled',?,?,?)`,[f.role.agentId,f.store.getWorkerSession(child).legacy_session_id,
    new Date().toISOString(),new Date().toISOString(),JSON.stringify({manualChildStop:{actor:"user",occurredAt:new Date().toISOString()}})]);
  f.store.db.run("UPDATE logical_sessions SET deletion_status='deleting' WHERE session_kind='worker' AND logical_session_id=?",[child]);
  const late=(await f.coordinator.acceptDispatch(f.source,{items:[{action:"send",workerSessionId:child,text:"fix",idempotencyKey:"held-again"}]})).dispatches[0];
  assert.equal(late.errorCode,"CHILD_PAUSED_BY_USER");
  await f.coordinator.recover();
  assert.equal((await f.coordinator.get(late.dispatchId)).mailbox_message_id,null);
  assert.equal(f.starts.length,1);
});

async function technicalBlock(t) {
  const f=await conflictRepairFixture(t);
  const waiting=await f.park(f.update("conflict_resolution_blocked"));
  const mail=await f.shadow.deliveryBlocked(waiting,f.mailbox);
  const row=await f.mailbox.raw(f.reference.logicalSessionId,mail.messageId);
  const work=f.store.getAgentTask(row.operation_id);
  return {...f,waiting,mail,work};
}

test("a technical block without a checklist resumes the same resolver even with coordination off",async t=>{
  const f=await technicalBlock(t);
  assert.equal(await f.turns.enabled(f.reference,f.work.source),true);
  let prompt;
  await f.start(f.work,input=>{
    prompt=JSON.parse(input.prompt);
    return {text:JSON.stringify({kind:"resume_conflict",items:[],reply:"补齐缺失的迁移登记",repairDispatchId:null})};
  });
  assert.equal(prompt.deliveryBlock.conflictNoticeId,f.notice.id);
  assert.equal(prompt.executionContext,null);
  const job=f.store.getWorktreeIntegrationJob(f.job.id);
  assert.equal(job.phase,"conflict_resolution_running");
  assert.equal(job.status,"paused");
  assert.equal(job.details.conflictResolution.decisionNotice,undefined);
  const op=f.store.getAgentTask(job.details.conflictResolution.instructionId);
  assert.equal(op.sessionId,f.resolution.sessionId);
  assert.equal(op.source.type,"worktree-integration");
  assert.equal(op.source.shadowSessionId,f.reference.logicalSessionId);
  assert.equal(op.source.deliveryOperationId,f.waiting.operationId);
  assert.equal(f.store.getMessageDeliveryForMessage(op.operationId).bindingId,f.store.getLogicalSession(f.resolver.id).activeBinding.bindingId);
  assert.equal(await f.shadow.deliveryBlocked(f.waiting,f.mailbox),null);
  assert.equal((await f.read()).progress.gitJobId,f.job.id);
  assert.equal(f.store.listAgentTasksForSession(f.resolution.sessionId).filter(w=>w.source.conflictNoticeId===f.notice.id).length,1);
});

test("a change to the conflict notice during planning prevents a stale admission",async t=>{
  const f=await technicalBlock(t);
  await f.start(f.work,()=>{
    f.update("conflict_waiting_for_user",{...f.resolution,decisionNotice:{...f.notice,id:"notice:choice"}});
    return {text:JSON.stringify({kind:"resume_conflict",items:[],reply:"过期修复指令",repairDispatchId:null})};
  });
  assert.equal(f.store.getWorktreeIntegrationJob(f.job.id).phase,"conflict_waiting_for_user");
  assert.equal(f.store.listAgentTasksForSession(f.resolution.sessionId).some(op=>op.source?.conflictNoticeId),false);
});

test("a sibling's reviewed fixed commit can unblock a resolver before either merge finishes",async t=>{
  const f=await technicalBlock(t);
  const repairId=await f.finish("migration",{closeoutMode:"model_review",reviewCriteria:"登记迁移版本"});
  const repair=await f.coordinator.get(repairId);
  const workerSessionId=repair.target_worker_session_id,shadowId=f.reference.logicalSessionId;
  const report=await f.shadow.publish({shadowId,turnId:"repair-review",revision:0,body:"迁移登记通过评审"});
  await f.shadow.recordDelivery({shadowId,workerSessionId,reportId:report.report_id,
    evidence:await f.shadow.deliveryEvidence(workerSessionId)});
  const git={...f.git,worktreeId:"tree:migration",headOid:"c".repeat(40)},now=new Date().toISOString();
  f.store.db.run(`INSERT INTO child_session_delivery_operations
    (operation_id,child_worker_session_id,parent_worker_session_id,project_id,approval_operation_id,snapshot_json,actor_json,state,phase,progress_json,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,'waiting','code','{}',?,?)`,["delivery:migration",workerSessionId,f.parent.id,f.project.id,
    report.report_id+":"+workerSessionId,JSON.stringify({git}),JSON.stringify(f.operation.actor),now,now]);
  await f.start(f.work,()=>({text:JSON.stringify({kind:"wait_repair",items:[],reply:"等待修复",repairDispatchId:repairId})}));
  const linked=await f.read();
  assert.deepEqual(linked.progress.conflictRepair,{noticeId:f.notice.id,dispatchId:repairId});
  const next=await f.shadow.deliveryBlocked(linked,f.mailbox);
  assert.notEqual(next.messageId,f.mail.messageId);
  assert.equal((await f.shadow.deliveryBlocked(linked,f.mailbox)).messageId,next.messageId);
  const row=await f.mailbox.raw(shadowId,next.messageId);
  await f.start(f.store.getAgentTask(row.operation_id),input=>{
    const block=JSON.parse(input.prompt).deliveryBlock;
    assert.equal(block.repair.status,"ready");
    assert.equal(block.repair.headOid,git.headOid);
    return {text:JSON.stringify({kind:"resume_conflict",items:[],reply:"只参考登记内容",repairDispatchId:repairId})};
  });
  const job=f.store.getWorktreeIntegrationJob(f.job.id);
  assert.equal(job.phase,"conflict_resolution_running");
  assert.ok(f.store.getAgentTask(job.details.conflictResolution.instructionId).text.includes(git.headOid));
  assert.equal(f.store.selectOne("SELECT state FROM child_session_delivery_operations WHERE operation_id='delivery:migration'").state,"waiting");
});

test("backend process recovers three accepted children and automation before any client, then continues after gateway disconnect",
  { timeout: 60000 }, async t => {
    const f = await fixture(t, "codex-app-server", true, true);
    const dir = f.store.dataRoot;
    const selection = join(dir, "selection.json");
    await writeFile(selection, JSON.stringify({ dataRoot: dir }));
    await f.shadow.ensure(f.parent.id);
    const actor = { type: "session", id: f.parent.id };
    const scheduler = new ScheduledSessionTaskService({
      store: projectWorkspaceTestStore(f.store), environment: "development", now: () => new Date(Date.now() - 10000),
      authorize: () => ({ projectId: f.project.id }), resolveRoute: () => assert.fail("seed cannot dispatch"),
      enqueue: () => assert.fail("seed cannot send")
    });
    const automation = await scheduler.create({ logicalSessionId: f.parent.id, name: "Recovery",
      scheduleType: "once", runAt: new Date(Date.now() - 5000).toISOString(), timezone: "UTC", message: "fixture only" }, actor);
    await scheduler.stop();
    const accept = async keys => (await f.coordinator.acceptDispatch(f.source,
      { items: keys.map(key => f.item(key)) })).dispatches.map(row => row.dispatchId);
    const original = await accept(["proc-a", "proc-b", "proc-c"]);
    const read = id => f.store.selectOne("SELECT status,operation_id,target_worker_session_id,error_code,error_message FROM session_coordination_dispatches WHERE dispatch_id=?", [id]);
    assert.ok(original.every(id => !read(id).operation_id));
    const listener = createNetServer();
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const port = listener.address().port;
    await new Promise(resolve => listener.close(resolve));
    const start = performance.now();
    const child = fork(new URL("./fixtures/headlessCoordinationBackend.mjs", import.meta.url), [], {
      cwd: new URL("..", import.meta.url), silent: true, execArgv: [],
      env: { HOME: dir, PATH: "/usr/bin:/bin", TMPDIR: tmpdir(), LANG: "en_US.UTF-8",
        CORPTIE_ENV: "development", CORPTIE_BACKEND_PORT: String(port),
        CORPTIE_DATA_ROOT_SELECTION_PATH: selection, CORPTIE_ENABLE_MOCK_SESSIONS: "0" }
    });
    let output = "";
    const log = data => { output = (output + data).slice(-2800); };
    child.stderr.on("data", log);
    child.stdout.on("data", log);
    child.on("message", async ({ id, command }) => {
      try { child.send({ id, proof: await f.starter.start(command) }); }
      catch (error) { if (child.connected) child.send({ id, error: error.message }); }
    });
    const exited = once(child, "exit");
    const until = async (label, check) => {
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
        if (await check()) return;
        await delay(50);
      }
      assert.fail(label + " " + JSON.stringify(original.map(read)) + "\n" + output);
    };
    const dispatched = ids => ids.every(id => {
      const row = read(id);
      assert.ok(row.operation_id || row.status !== "failed", JSON.stringify(row));
      return row.operation_id && row.target_worker_session_id;
    });
    try {
      // The test does not issue even a health request until the durable evidence exists.
      await until("headless dispatch", () => dispatched(original));
      const elapsed = performance.now() - start;
      const first = original.map(read);
      assert.equal(new Set(first.map(row => row.target_worker_session_id)).size, 3);
      assert.equal(new Set(first.map(row => row.operation_id)).size, 3);
      await until("automation", () => f.store.listScheduledSessionRuns(automation.automationId).length > 0);
      t.diagnostic("Three distinct operations without any HTTP read in " + elapsed.toFixed(1) + " ms");
      const token = (await readFile(join(dir, "client-devices", "admin-token"), "utf8")).trim();
      const gateway = () => fetch("http://127.0.0.1:" + port + "/client/v1/projects?limit=5",
        { headers: { authorization: "Bearer " + token, connection: "close" } });
      const response = await gateway();
      assert.equal(response.status, 200);
      await response.json();
      const followup = await accept(["disconnected"]);
      await until("dispatch after disconnect", () => dispatched(followup));
      const reconnected = await gateway();
      assert.equal(reconnected.status, 200);
      await reconnected.json();
      assert.deepEqual(original.map(id => read(id).operation_id), first.map(row => row.operation_id));
      assert.equal(f.starts.length, 4);
    } finally {
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 5000);
      try { await exited; } finally { clearTimeout(force); }
    }
    assert.equal(child.exitCode, 0, output);
  });

test("native revision binds the reviewed result to a delegated amendment and cannot redirect or replay it",async t=>{
  const f=await recoveryFixture(t);
  const original = await f.finish("revision",{closeoutMode:"user_signoff"});
  const childId=(await f.coordinator.get(original)).target_worker_session_id;
  const port=projectWorkspaceTestStore(f.store);
  const read=()=>port.query("readChildDeliveryWorkerSessionStatus",[childId]);
  const actor={type:"user",id:"user:paired-device:windows"};
  const {revisionOffer} = await read();
  assert.equal(revisionOffer?.dispatchId,original);
  assert.equal(revisionOffer.finalMessageId,"final:revision");
  const input={action:"request_revision",parentWorkerSessionId:f.parent.id,reason:"补齐失败分支",
    dispatchId:original,revision:revisionOffer.revision,confirmed:true,requestId:"f72f90d4-10c9-456d-b1eb-023875790586"};
  const run=(patch={},principal=actor)=>port.command("requestNativeChildRevision",[childId,{...input,...patch},principal]);
  await assert.rejects(run({},{type:"session",id:f.parent.id}),{code:"DIRECT_USER_INTENT_REQUIRED"});
  for(const changed of [{parentWorkerSessionId:"other"},{revision:"stale"},{confirmed:false},{reason:" "}])
    await assert.rejects(run(changed),{code:"CHILD_REVIEW_CHANGED"});
  const reply=await run();
  const row=await f.coordinator.get(reply.dispatchId);
  assert.equal(row.target_worker_session_id,childId);
  assert.equal(row.executor_session_id,f.original.shadow_session_id);
  assert.equal(JSON.parse(row.runtime_json).nativeRevision.actorId,actor.id);
  assert.equal((await read()).revisionOffer,undefined);
  await assert.rejects(run(),{code:"CHILD_REVIEW_CHANGED"});
  assert.equal(row.status,"queued");
  const work=f.store.getAgentTask(row.operation_id);
  assert.equal(work.source.mailboxMessageId,row.mailbox_message_id);
  assert.equal(work.source.coordinationDispatchId,reply.dispatchId);
  assert.equal(work.source.coordinationPurpose,"child_instruction");
  assert.ok(work.text.includes(input.reason));
  assert.equal(work.sessionId,f.store.getLogicalSession(childId).legacySessionId);
});
