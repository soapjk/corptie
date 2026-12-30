import { prepareLegacySchemaFixture } from "./helpers/legacySchemaFixture.mjs";
import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";
import { sessionToolTestAuthority } from "./helpers/sessionToolTestAuthority.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AsyncCorptieStore } from "../src/store/asyncCorptieStore.mjs";
import { AsyncSessionChannelService } from "../src/application/asyncCoordinationServices.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { CollaborationCore } from "../src/collaboration/collaborationCore.mjs";
import { SessionChannelService } from "../src/collaboration/sessionChannelService.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { SessionCollaborationService } from "../src/application/sessionCollaborationService.mjs";
import { createCollaborationHttpRoutes } from "../src/application/collaborationHttpComposition.mjs";
import { callCollaborationDynamicTool } from "../src/collaboration/collaborationDynamicTools.mjs";
import { createServer } from "node:http";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-session-channel-"));
  const store = new CorptieStore({
    dbPath: join(directory, "corptie.sqlite"),
    configPath: join(directory, "config.json")
  });
  await store.initialize();
  const core = new CollaborationCore(store);
  core.registerAgent({ agentId: "agent:a", name: "Agent A" });
  core.registerAgent({ agentId: "agent:b", name: "Agent B" });
  const project = store.createProject({
    id: "work:channel", name: "Channel"
  });
  for (const endpoint of [
    { provider: "provider:a", logical: "session:a", agent: "agent:a", item: "session:a" },
    { provider: "provider:b", logical: "session:b", agent: "agent:b", item: "session:b" }
  ]) {
    store.createWorkerSession({
      id: endpoint.item, projectId: project.id, title: endpoint.item.replaceAll(":","_"), mainAgentId: endpoint.agent
    }, { originType: "direct_user" });
    store.createSession({
      id: endpoint.logical, title: endpoint.logical, provider: "test-provider", agentId: endpoint.agent,
      sessionKind: "worker", projectId: project.id, logicalSessionId: endpoint.logical, workerSessionId: endpoint.item, cwd: directory
    });
    store.createLogicalSessionRoute({
      logicalSessionId: endpoint.logical,
      legacySessionId: endpoint.logical,
      providerThreadId: endpoint.provider,
      providerSessionId: endpoint.provider,
      providerId: "test-provider",
      boundCwd: directory,
      sessionName: endpoint.logical
    });
    core.bindSession({ agentId: endpoint.agent, sessionId: endpoint.logical });
  }
  let ordinal = 0;
  const service = new SessionChannelService({
    store,
    collaborationCore: core,
    idFactory: () => `id-${++ordinal}`,
    clock: () => "2026-08-31T12:00:00.000Z"
  });
  return { directory, store, service };
}

async function childFixture(t) {
  const f = await fixture();
  t.after(async () => { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); });
  f.store.createWorkerSession({ id: "session:child", projectId: "work:channel", title: "Child", parentWorkerSessionId: "session:a" }, {},
    { expectedParentResourceVersion: f.store.getWorkerSession("session:a").ownership_revision });
  f.store.createSession({ id: "session:child", title: "Child", agentId: "agent:b", sessionKind: "worker",
    projectId: "work:channel", workerSessionId: "session:child", cwd: f.directory });
  f.store.createLogicalSessionRoute({ logicalSessionId: "session:child", legacySessionId: "session:child",
    providerThreadId: "provider:child", providerSessionId: "provider:child", providerId: "another-provider",
    boundCwd: f.directory, sessionName: "Child" });
  f.service.collaborationCore.bindSession({ agentId: "agent:b", sessionId: "session:child" });
  f.input = { requestingSessionId: "session:child", recipientSessionId: "session:a", body: "需要确定接口约定",
    deliveryIntent: "response_required", messageKind: "question", idempotencyKey: "child-first" };
  return f;
}

function addRequestShadow(f, name, requestId) {
  const logicalSessionId = "session:" + name;
  const id = logicalSessionId;
  f.store.createOwnedSession({ logicalSessionId, title: name, agentId: "agent:a", sessionKind: "worker",
    projectId: "work:channel", providerId: "test-provider" });
  f.store.createLogicalSessionRoute({ logicalSessionId, legacySessionId: id, sessionKind: "worker", projectId: "work:channel", providerThreadId: id,
    providerSessionId: id, providerId: "test-provider", boundCwd: f.directory, sessionName: name });
  f.service.collaborationCore.bindSession({ agentId: "agent:a", sessionId: id });
  f.store.db.run(`INSERT INTO coordination_requests (request_id, main_session_id, parent_worker_session_id, message_id,
    shadow_session_id, status, created_at, updated_at) VALUES (?, 'session:a', 'session:a', ?, ?, 'running',
    CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) ON CONFLICT(request_id) DO UPDATE SET shadow_session_id=excluded.shadow_session_id`,
    [requestId, "message:" + requestId, logicalSessionId]);
  return { requestingSessionId: logicalSessionId, recipientSessionId: "session:b",
    providerBindingId: f.store.getLogicalSession(logicalSessionId).activeBinding.bindingId,
    body: "review", idempotencyKey: "shared-key" };
}

test("parent and child cannot fall back to direct delivery without a summary router", async t => {
  const f = await childFixture(t);
  const sent = f.service.requestChannel(f.input);
  const reply = f.service.sendMessage({channelId:sent.channel.channelId, senderSessionId:"session:a",
    body:"answer", idempotencyKey:"parent-reply"});
  for (const delivery of [sent.delivery, reply.delivery]) {
    assert.throws(() => f.service.resolveDeliveryRoute(delivery.deliveryId), {code:"SHADOW_OWNER_UNAVAILABLE"});
  }
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM agent_operations WHERE channel_delivery_id IS NOT NULL").n, 0);
});

test("a replacement request shadow reuses the same send and retired executors cannot send again", async t => {
  const f = await childFixture(t);
  const first = addRequestShadow(f, "executor", "request:1");
  const sent = f.service.requestChannel(first);
  assert.equal(sent.message.senderSessionId, "session:a");
  assert.throws(() => f.service.requestChannel({ ...first, recipientSessionId: "session:a" }),
    { code: "CHANNEL_SELF_TARGET_FORBIDDEN" });
  assert.throws(() => f.service.requestChannel({ ...first, requestingSessionId: "session:b", providerBindingId: null,
    recipientSessionId: first.requestingSessionId }), { code: "SESSION_UNAVAILABLE" });
  const next = addRequestShadow(f, "replacement", "request:1");
  assert.equal(f.service.requestChannel(next).message.messageId, sent.message.messageId);
  const follow = f.service.sendMessage({ channelId: sent.channel.channelId, senderSessionId: next.requestingSessionId,
    body: "follow up", idempotencyKey: "follow", providerBindingId: next.providerBindingId });
  assert.equal(follow.message.senderSessionId, "session:a");
  const execution = f.service.getDeliveryEnvelope(follow.delivery.deliveryId).message.execution;
  assert.equal(execution.sessionId, "session:replacement");
  assert.equal(execution.bindingId, next.providerBindingId);
  f.store.db.run("UPDATE coordination_requests SET status='completed' WHERE request_id='request:1'");
  assert.throws(() => f.service.requestChannel(next), { code: "COORDINATION_DELEGATION_UNAVAILABLE" });
  f.store.db.run("UPDATE logical_sessions SET archived=1 WHERE logical_session_id IN ('session:executor','session:replacement')");
  const reply = f.service.sendMessage({ channelId: sent.channel.channelId, senderSessionId: "session:b",
    body: "answer", idempotencyKey: "reply", inReplyToMessageId: sent.message.messageId });
  assert.equal(reply.delivery.recipientSessionId, "session:a");
  assert.equal(f.service.resolveDeliveryRoute(reply.delivery.deliveryId).providerSessionId, "session:a");
});

test("concurrent Super Mode requests write one main-session card per message, including after restart", async t => {
  const f = await fixture();
  const stores = [], published = [];
  t.after(async () => {
    await Promise.all(stores.map(store => store.close()));
    await rm(f.directory, { recursive: true, force: true });
  });
  const first = addRequestShadow(f, "first", "request:one");
  const second = addRequestShadow(f, "second", "request:two");
  await f.store.close();
  async function open() {
    const store = new AsyncCorptieStore({ dbPath: join(f.directory, "corptie.sqlite"),
      configPath: join(f.directory, "config.json"), dataRoot: f.directory, readConcurrency: 1,
      onQueueProductEvents: ids => published.push(...ids) });
    stores.push(store);
    await store.initialize();
    return { store, channels: new AsyncSessionChannelService({ store,
      publishSessionItem: () => assert.fail("direct sends must skip provisional confirmation") }) };
  }
  const { store, channels } = await open();
  const [a, replay, b] = await Promise.all([first, first, second].map(input => channels.requestChannel(input)));
  assert.equal(a.message.messageId, replay.message.messageId);
  assert.notEqual(a.message.messageId, b.message.messageId);
  assert.equal(a.channel.channelId, b.channel.channelId);
  assert.equal(a.message.senderSessionId, "session:a");
  const outbox = await store.query("readPendingProductEventOutbox", [50]);
  const cards = outbox.filter(event => event.type === "SessionChannelMessageSent");
  assert.equal(cards.length, 2);
  assert.deepEqual(published.sort(), cards.map(card => card.outboxId).sort());
  await store.close();
  const restarted = await open();
  assert.equal((await restarted.channels.requestChannel(first)).message.messageId, a.message.messageId);
  assert.equal((await restarted.channels.listMessages(a.channel.channelId, "session:a")).length, 2);
  assert.equal(published.length, 2);
  for (const [message, turn, executor] of [[a.message, "request:one", "first"], [b.message, "request:two", "second"]]) {
    const id = `session-channel-message:${message.messageId}:outbound`;
    const item = await restarted.store.getSessionItem("session:a", id);
    assert.equal(item.turnId, turn);
    assert.equal(item.status, "sent");
    const metadata = JSON.parse(item.rawMetadataJSON);
    assert.equal(metadata.collaborationInitiatorSessionId, "session:a");
    assert.equal(metadata.collaborationRecipientSessionId, "session:b");
    assert.equal(metadata.collaborationDirection, "outbound");
    assert.equal(await restarted.store.getSessionItem("session:" + executor, id), null);
    assert.equal(await restarted.store.getSessionItem("session:b", id), null);
  }
});

test("existing endpoints send once despite legacy preferences and respect revocation both ways", async t => {
  const f = await childFixture(t);
  f.store.config.collaboration = { requireFirstMessageConfirmation: true };
  const input = { requestingSessionId: "session:a", recipientSessionId: "session:b", body: "协作消息", idempotencyKey: "first" };
  assert.throws(() => f.service.requestChannel({ ...input, workerSessionId: "session:child" }),
    { code: "CHANNEL_TARGET_RESOURCE_MISMATCH" });
  const sent = f.service.requestChannel(input);
  assert.equal(sent.status, "sent");
  assert.equal(sent.routeAuthorization, "direct_session");
  assert.equal(f.service.pendingRequestForSession("session:a"), null);
  assert.equal(f.service.getRequest(sent.requestId, "session:b"), null);
  assert.equal(f.service.getRequest(sent.requestId, "session:a").firstMessageId, sent.message.messageId);
  assert.equal(f.service.requestChannel(input).message.messageId, sent.message.messageId);
  assert.throws(() => f.service.requestChannel({ ...input, body: "changed" }), { code: "CHANNEL_IDEMPOTENCY_CONFLICT" });
  assert.throws(() => f.service.requestChannel({ ...input, providerBindingId: "stale" }), { code: "STALE_SESSION_ROUTE" });
  f.service.revokeChannel(sent.channel.channelId, "session:b", "Stop");
  for (const [from, to] of [["a", "b"], ["b", "a"]]) {
    assert.throws(() => f.service.requestChannel({ ...input, requestingSessionId: "session:" + from,
      recipientSessionId: "session:" + to, idempotencyKey: "after-revoke" }), { code: "CHANNEL_REVOKED" });
  }
  assert.throws(() => f.service.requestChannel(input), { code: "CHANNEL_NOT_ACTIVE" });
  assert.equal(f.service.listPendingRequestRoutes().length, 0);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_collaboration_messages").n, 1);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_collaboration_channel_requests").n, 1);
  assert.throws(() => f.service.requestChannel({ ...input, recipientSessionId: "session:absent", idempotencyKey: "absent" }), { code: "SESSION_NOT_FOUND" });
  assert.throws(() => f.service.requestChannel({ ...input, recipientSessionId: "session:a", idempotencyKey: "self" }), { code: "CHANNEL_SELF_TARGET_FORBIDDEN" });
});

test("an event failure rolls back the Channel, delivery and message and a retry can still send", async t => {
  const f = await childFixture(t);
  const input = { ...f.input, recipientSessionId: "session:b" };
  f.service.emitEvent = () => { throw new Error("outbox unavailable"); };
  assert.throws(() => f.service.requestChannel(input), /outbox unavailable/);
  for (const table of ["channels", "messages", "deliveries", "channel_requests", "channel_authorizations"]) {
    assert.equal(f.store.selectOne(`SELECT COUNT(*) n FROM session_collaboration_${table}`).n, 0);
  }
  let cards = 0;
  f.service.emitEvent = () => { cards++; };
  const sent = f.service.requestChannel(input);
  assert.equal(f.service.requestChannel(input).message.messageId, sent.message.messageId);
  assert.equal(cards, 1);
});

test("upgrade retires only unsent existing-target prompts and never replays them", async t => {
  const f = await childFixture(t);
  const createdAt = "2026-10-05T00:00:00Z";
  const request = { body: "old message", messageKind: "message" };
  for (const target of ["session:b", null]) {
    const requestId = target ? "old" : "create";
    f.store.records.sessionChannel.insertRequest({ requestId, requestingSessionId: "session:a",
      requestedRecipientSessionId: target, requestJson: JSON.stringify(request), idempotencyKey: requestId, createdAt });
    const id = `session-channel-authorization:${requestId}`;
    f.store.upsertTimelineItemProjection("session:a", { id, turnId: id, type: "collaborationConfirmation",
      status: "pending", turnStatus: "waiting_approval", title: "Authorize", text: "", createdAt,
      rawMetadataJSON: JSON.stringify({ collaborationConfirmationStatus: "pending", presentationText: request.body }) });
  }
  prepareLegacySchemaFixture(f.store.db);
  f.store.db.run("PRAGMA user_version = 43");
  assert.equal(f.store.migrate(), true);
  assert.equal(f.store.migrate(), false);
  assert.deepEqual(f.service.listPendingRequestRoutes().map(row => row.requestId), ["create"]);
  assert.equal(f.service.getRequest("old").failure.code, "CHANNEL_CONFIRMATION_RETIRED");
  assert.equal(f.service.requestChannel({ requestingSessionId: "session:a", recipientSessionId: "session:b",
    body: request.body, idempotencyKey: "old" }).status, "failed");
  assert.equal(f.service.confirmRequest("old").status, "failed");
  for (const [requestId, status] of [["old", "failed"], ["create", "pending"]]) {
    const card = f.store.getSessionItem("session:a", `session-channel-authorization:${requestId}`);
    assert.equal(card.status, status);
    assert.equal(JSON.parse(card.rawMetadataJSON).collaborationConfirmationStatus, status);
  }
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_collaboration_messages").n, 0);
});

test("either current parent or child can initiate a fresh cross-Provider Channel without user confirmation", async t => {
  for (const reverse of [false, true]) for (const intent of ["action_required", "response_required", "notification", "acknowledgement"]) {
    await t.test(`${reverse ? "child-first" : "parent-first"}:${intent}`, async t => {
      const f = await childFixture(t);
      const input = { ...f.input, deliveryIntent: intent, ...(reverse ? {} : {
        requestingSessionId: "session:a", recipientSessionId: "session:child"
      }) };
      const result = f.service.requestChannel(input);
      assert.equal(result.status, "sent");
      assert.equal(result.routeAuthorization, "direct_session");
      assert.equal(result.message.senderSessionId, input.requestingSessionId);
      assert.equal(result.message.recipientSessionId, input.recipientSessionId);
      assert.equal(result.message.deliveryIntent, intent);
      assert.equal(f.service.requestChannel(input).message.messageId, result.message.messageId);
      assert.equal(f.service.pendingRequestForSession(input.requestingSessionId), null);
      const evidence = JSON.parse(f.store.selectOne("SELECT evidence_json FROM session_collaboration_channel_authorizations WHERE request_id=?", [result.requestId]).evidence_json);
      assert.equal(evidence.type, "direct_session");
      assert.equal(evidence.sourceSessionId, input.requestingSessionId);
      assert.equal(evidence.recipientSessionId, input.recipientSessionId);
      for (const table of ["session_collaboration_channels", "session_collaboration_messages", "session_collaboration_channel_authorizations"]) {
        assert.equal(f.store.selectOne(`SELECT COUNT(*) AS n FROM ${table}`).n, 1);
      }
    });
  }
});

test("siblings reuse a Channel, cross-Project Sessions send directly and archived senders fail", async t => {
  const f = await childFixture(t);
  assert.equal(f.service.requestChannel({ ...f.input, recipientSessionId: "session:b", idempotencyKey: "unrelated" }).status, "sent");
  f.store.createWorkerSession({ id: "session:sibling", projectId: "work:channel", title: "Sibling", parentWorkerSessionId: "session:a" }, {},
    { expectedParentResourceVersion: f.store.getWorkerSession("session:a").ownership_revision });
  f.store.createSession({ id: "session:sibling", title: "Sibling", agentId: "agent:b", sessionKind: "worker",
    projectId: "work:channel", workerSessionId: "session:sibling", cwd: f.directory });
  f.store.createLogicalSessionRoute({ logicalSessionId: "session:sibling", legacySessionId: "session:sibling",
    providerThreadId: "provider:sibling", providerSessionId: "provider:sibling", providerId: "another-provider",
    boundCwd: f.directory, sessionName: "Sibling" });
  const siblings = { ...f.input, recipientSessionId: "session:sibling", idempotencyKey: "siblings" };
  // Seed a persisted channel from before sibling messaging was restricted.
  f.store.db.run(`INSERT INTO session_collaboration_channels
    (channel_id,session_a_id,session_b_id,status,requested_by_session_id,authorized_at,created_at,updated_at)
    VALUES ('channel:old','session:child','session:sibling','active','session:child',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`);
  f.store.db.run(`INSERT INTO session_collaboration_messages
    (message_id,channel_id,sender_session_id,recipient_session_id,body,idempotency_key,created_at)
    VALUES ('message:old','channel:old','session:child','session:sibling','Original message','old',CURRENT_TIMESTAMP)`);
  f.store.db.run(`INSERT INTO session_collaboration_deliveries
    (delivery_id,message_id,recipient_session_id,created_at,updated_at)
    VALUES ('delivery:old','message:old','session:sibling',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`);
  assert.ok(f.service.sendMessage({ channelId: "channel:old", senderSessionId: "session:sibling",
    body: "reply", inReplyToMessageId: "message:old", idempotencyKey: "old-channel-reply" }).message.messageId);
  assert.equal(f.service.resolveDeliveryRoute("delivery:old").sessionId, "session:sibling");
  assert.equal(f.service.requestChannel(siblings).channel.channelId, "channel:old");
  assert.equal(f.service.requestChannel(f.input).status, "sent");
  f.store.createProject({ id: "work:other", name: "Other" });
  f.store.createWorkerSession({ id: "session:other", projectId: "work:other", title: "Other", mainAgentId: "agent:b" });
  f.store.createSession({ id: "session:other", title: "Other", agentId: "agent:b", sessionKind: "worker",
    projectId: "work:other", workerSessionId: "session:other", cwd: f.directory });
  f.store.createLogicalSessionRoute({ logicalSessionId: "session:other", legacySessionId: "session:other",
    providerThreadId: "provider:other", providerSessionId: "provider:other", providerId: "another-provider",
    boundCwd: f.directory, sessionName: "Other" });
  assert.equal(f.service.requestChannel({ ...f.input, recipientSessionId: "session:other", idempotencyKey: "cross-project" }).status, "sent");
  f.store.db.run("UPDATE logical_sessions SET archived=1 WHERE logical_session_id='session:child'");
  assert.throws(() => f.service.requestChannel({ ...f.input, idempotencyKey: "archived" }), { code: "SESSION_UNAVAILABLE" });
});

test("HTTP tool sends once without staging a confirmation or duplicating a wake on replay", async t => {
  const f = await childFixture(t), events = [], notified = [];
  f.service.emitEvent = (type, payload, options) => events.push({ type, payload, options });
  const scoped = new SessionCollaborationService({ store: projectWorkspaceTestStore(f.store), projectService: new ProjectApplicationService({ store: projectWorkspaceTestStore(f.store) }),
    collaborationCore: f.service.collaborationCore, defaultProviderId: "test-provider",
    projectSessionStartApplicationService: { start: async () => assert.fail("must not create a Task") } });
  let scheduled = 0;
  const route = createCollaborationHttpRoutes({ collaborationCore: f.service.collaborationCore,
    sessionCollaborationV2Enabled: true, sessionCollaborationService: scoped, sessionChannelService: f.service,
    emitEvent: (type, payload, options) => events.push({ type, payload, options }),
    notifyChannelRecipient: recipient => notified.push(recipient),
    syncSessionChannelDeliveriesIntoAgentWorkQueue: async () => { scheduled++; } });
  const server = createServer((request, response) => {
    if (!route({ request, response, url: new URL(request.url, "http://localhost") })) { response.writeHead(404); response.end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const client = { post: async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: "POST",
      headers: { "content-type": "application/json", "x-corptie-agent-id": "agent:b", "x-corptie-session-id": "session:child",
        "x-corptie-worker-session-id": "session:child", "x-corptie-work-id": "work:channel" }, body: JSON.stringify(body) });
    const value = await response.json(); assert.equal(response.status, 201, JSON.stringify(value)); return value;
  } };
  const input = { recipient_session_id: "session:a", body: f.input.body, message_kind: "question",
    delivery_intent: "response_required", idempotency_key: f.input.idempotencyKey };
  const result = await callCollaborationDynamicTool(client, "corptie_collaboration_channel_open", input);
  assert.equal(result.request.status, "sent");
  assert.equal(result.coordination.requiresUserAction, false);
  assert.equal(result.coordination.delivery, "push");
  assert.equal(result.request.message.senderSessionId, "session:child");
  assert.deepEqual(events.map(event => event.type), ["SessionChannelMessageSent"]);
  assert.equal(events[0].payload.message.messageId, result.request.message.messageId);
  const replay = await callCollaborationDynamicTool(client, "corptie_collaboration_channel_open", input);
  assert.equal(replay.request.message.messageId, result.request.message.messageId);
  assert.equal(events.length, 1);
  assert.equal(scheduled, 1);
  assert.deepEqual(notified, ["session:a"]);
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_collaboration_deliveries").n, 1);
});

test("direct send creates one durable Session pair and supports both directions", async () => {
  const value = await fixture();
  try {
    assert.throws(() => value.service.requestChannel({
      requestingSessionId: "session:a",
      recipientSessionId: "session:b",
      body: "Invalid pre-channel reply",
      inReplyToMessageId: "channel_message:missing",
      idempotencyKey: "open:invalid-reply"
    }), { code: "CHANNEL_REPLY_REQUIRES_ACTIVE_CHANNEL" });

    const sent = value.service.requestChannel({
      requestingSessionId: "session:a",
      recipientSessionId: "session:b",
      body: "Can you help?",
      messageKind: "question",
      idempotencyKey: "open:1"
    });
    assert.equal(sent.status, "sent");
    assert.equal(value.service.listChannels("session:a").length, 1);
    const channel = sent.channel;
    assert.deepEqual([channel.sessionAId, channel.sessionBId], ["session:a", "session:b"]);
    assert.equal(channel.status, "active");

    const firstMessages = value.service.listMessages(channel.channelId, "session:a");
    assert.equal(firstMessages[0].body, "Can you help?");
    assert.equal(firstMessages[0].senderSessionId, "session:a");
    assert.equal(firstMessages[0].recipientSessionId, "session:b");

    const reply = value.service.sendMessage({
      channelId: channel.channelId,
      senderSessionId: "session:b",
      body: "Yes.",
      inReplyToMessageId: firstMessages[0].messageId,
      idempotencyKey: "reply:1"
    });
    assert.equal(reply.message.senderSessionId, "session:b");
    assert.equal(reply.message.recipientSessionId, "session:a");
    assert.equal(value.service.listMessages(channel.channelId, "session:b").length, 2);
    assert.throws(() => value.service.sendMessage({
      channelId: channel.channelId,
      senderSessionId: "session:b",
      body: "Different payload",
      idempotencyKey: "reply:1"
    }), { code: "CHANNEL_IDEMPOTENCY_CONFLICT" });
    assert.throws(() => value.service.sendMessage({
      channelId: channel.channelId,
      senderSessionId: "session:b",
      body: "Reply to missing",
      inReplyToMessageId: "channel_message:missing",
      idempotencyKey: "reply:missing"
    }), { code: "CHANNEL_REPLY_MESSAGE_NOT_FOUND" });
    assert.throws(() => value.service.requestChannel({
      requestingSessionId: "session:a",
      recipientSessionId: "session:b",
      body: "Changed initial payload",
      messageKind: "question",
      idempotencyKey: "open:1"
    }), { code: "CHANNEL_IDEMPOTENCY_CONFLICT" });

    const reused = value.service.requestChannel({
      requestingSessionId: "session:a",
      recipientSessionId: "session:b",
      body: "Another topic",
      idempotencyKey: "open:2"
    });
    assert.equal(reused.status, "sent");
    assert.equal(reused.channel.channelId, channel.channelId);
    assert.equal(value.store.selectAll("SELECT * FROM session_collaboration_channels").length, 1);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("a Session Channel delivery uses its own Agent queue foreign key", async () => {
  const value = await fixture();
  try {
    const sent = value.service.requestChannel({
      requestingSessionId: "session:a",
      recipientSessionId: "session:b",
      body: "Deliver through the Session Channel queue.",
      idempotencyKey: "open:channel-queue"
    });
    const delivery = sent.delivery;

    const queued = value.store.enqueueAgentTask({
      operationId: `delivery:${delivery.deliveryId}`,
      agentId: "agent:b",
      sessionId: "session:b",
      kind: "collaboration",
      priority: 50,
      text: "Trusted Channel envelope",
      source: { type: "session_channel", deliveryId: delivery.deliveryId },
      localVisibility: "status_only",
      channelDeliveryId: delivery.deliveryId,
      createdAt: delivery.createdAt
    });

    assert.equal(queued.deliveryId, delivery.deliveryId);
    assert.equal(value.store.getAgentTaskForDelivery(delivery.deliveryId)?.operationId, queued.operationId);
    const stored = value.store.selectOne(
      "SELECT delivery_id, channel_delivery_id FROM agent_operations WHERE operation_id=?",
      [queued.operationId]
    );
    assert.equal(stored.delivery_id, null);
    assert.equal(stored.channel_delivery_id, delivery.deliveryId);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("Task creation origin is immutable provenance and does not create hierarchy", async () => {
  const value = await fixture();
  try {
    const item = value.store.createWorkerSession({
      id: "session:independent",
      projectId: "work:channel",
      title: "Independent"
    }, {
      originType: "session",
      creatorSessionId: "session:a",
      creationContextWorkerSessionId: "session:a",
      operationId: "create:independent"
    });
    const origin = value.store.getWorkerSessionCreationOrigin(item.id);
    assert.equal(origin.originType, "session");
    assert.equal(origin.creatorSessionId, "session:a");
    assert.equal(origin.creationContextWorkerSessionId, "session:a");
    const stored = value.store.getWorkerSession(item.id);
    assert.equal(stored.source_worker_session_id, null);
    assert.equal(stored.parent_logical_session_id, null);
    assert.equal(stored.collaboration_relation, null);
    assert.deepEqual(value.store.listWorkerSessionDependencies(item.id), []);
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

test("one authorization can provision the missing Task and Session before activating the Channel", async () => {
  const value = await fixture();
  try {
    const projectService = new ProjectApplicationService({ store: projectWorkspaceTestStore(value.store) });
    const launches = [];
    const provisioning = new SessionCollaborationService({
      store: projectWorkspaceTestStore(value.store),
      projectService,
      collaborationCore: value.service.collaborationCore,
      defaultProviderId: "test-provider",
      projectSessionStartApplicationService: { start: async (command) => {
        const task = value.store.getWorkerSession(command.workerSessionId);
        const agent = value.store.getAgent(command.assigneeAgentId);
        launches.push({ workerSessionId: task.id, agentId: agent.agentId });
        value.store.createSession({
          id: task.id, title: command.title, agentId: agent.agentId,
          sessionKind: "worker", projectId: task.project_id, workerSessionId: task.id,
          cwd: value.directory
        });
        value.store.createLogicalSessionRoute({
          logicalSessionId: command.workerSessionId, legacySessionId: task.id,
          providerThreadId: "provider:created", providerSessionId: "provider:created",
          providerId: "test-provider", boundCwd: value.directory, sessionName: command.title
        });
        value.service.collaborationCore.bindSession({ agentId: agent.agentId, sessionId: task.id });
        value.store.bindSessionToWorkerSession(task.id, task.id, task.project_id);
        return { status: "ready", session: value.store.getSession(task.id) };
      } }
    });
    const pending = value.service.requestChannel({
      requestingSessionId: "session:a",
      targetProjectId: "work:channel",
      sessionAgentId: "agent:b",
      body: "Please join this Channel.",
      idempotencyKey: "provision:1"
    });
    assert.equal(pending.requestedRecipientSessionId, null);
    assert.equal(pending.request.reservedWorkerSessionId, undefined);
    assert.equal(launches.length, 0);

    const target = await provisioning.prepareChannelRequestTarget(pending);
    assert.match(target.workerSessionId, /^session:[0-9a-f-]{36}$/);
    assert.equal(target.recipientSessionId, target.workerSessionId);
    assert.equal(value.service.getRequest(pending.requestId).request.reservedWorkerSessionId, target.workerSessionId);
    assert.equal((await provisioning.prepareChannelRequestTarget(pending)).recipientSessionId, target.workerSessionId);
    assert.throws(() => value.service.confirmRequest(pending.requestId, {recipientSessionId:"session:b"}, {type:"direct_user"}),
      {code:"CHANNEL_TARGET_RESOURCE_MISMATCH"});
    assert.equal(value.service.getRequest(pending.requestId).status, "pending");
    assert.equal(target.created, true);
    assert.equal(launches.length, 1);
    const origin = value.store.getWorkerSessionCreationOrigin(target.workerSessionId);
    assert.equal(origin.creatorSessionId, "session:a");
    assert.equal(origin.creationContextWorkerSessionId, "session:a");
    const provisioned = value.store.getWorkerSession(target.workerSessionId);
    assert.equal(provisioned.title, "Please_join_this_Channel_");
    assert.equal(provisioned.title, pending.request.title);
    assert.equal(provisioned.auto_title_enabled, 1);
    assert.equal(provisioned.parent_logical_session_id, null);
    assert.equal(provisioned.source_worker_session_id, null);

    const confirmed = value.service.confirmRequest(pending.requestId, target, { type: "direct_user" });
    assert.equal(confirmed.status, "confirmed");
    assert.equal(value.service.getChannel(confirmed.channelId).status, "active");
  } finally {
    value.store.close();
    await rm(value.directory, { recursive: true, force: true });
  }
});

// Exercise the real SQLite store, shared queue and Provider-neutral dispatch.
async function mailboxFixture(options = {}) {
  const f = await fixture();
  const { SessionChannelMailboxService } = await import("../src/collaboration/sessionChannelMailboxService.mjs");
  const { channel: confirmed, delivery: head } = f.service.requestChannel({ requestingSessionId: "session:a", recipientSessionId: "session:b",
    body: "first", idempotencyKey: "batch:first" });
  let timestamp = Date.parse("2026-08-31T12:00:00.000Z");
  const mailbox = new SessionChannelMailboxService({ store: f.store, sessionChannelService: f.service,
    clock: () => timestamp, ...options });
  let ordinal = 0;
  const send = (body, extra = {}) => f.service.sendMessage({ channelId: confirmed.channelId,
    senderSessionId: "session:a", body, idempotencyKey: `batch:extra:${++ordinal}`, ...extra });
  const enqueue = (delivery = head, createdAt = delivery.createdAt) => f.store.enqueueAgentTask({
    operationId: `delivery:${delivery.deliveryId}`, agentId: "agent:b", sessionId: "session:b", kind: "collaboration",
    priority: 50, text: "first", channelDeliveryId: delivery.deliveryId, createdAt,
    source: { type: "session_channel", channelId: confirmed.channelId, deliveryId: delivery.deliveryId,
      senderSessionId: "session:a", recipientSessionId: "session:b" }
  });
  const close = async () => { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); };
  return { ...f, mailbox, channelId: confirmed.channelId, head, send, enqueue, close,
    advance: ms => { timestamp += ms; } };
}

test("mailbox folds five pending messages into one immutable batch and cancels legacy queued followers", async () => {
  const f = await mailboxFixture();
  try {
    const headProject = f.enqueue();
    const followers = Array.from({ length: 4 }, (_, i) => f.send(`part ${i + 2}`).delivery);
    followers.forEach(delivery => f.enqueue(delivery));
    assert.equal(f.mailbox.waitMs(f.head.deliveryId, headProject.operationId), 2000);
    f.advance(6000);
    assert.equal(f.mailbox.waitMs(f.head.deliveryId, headProject.operationId), 0);
    f.store.claimAgentTask(headProject.operationId);
    const batch = f.mailbox.prepareBatch(f.head.deliveryId, headProject.operationId);
    assert.equal(f.mailbox.getItems(batch.batch_id).length, 5);
    assert.equal(f.store.listQueuedAgentTasksForSession("session:b").length, 0);
    assert.equal(f.store.getAgentTask(`delivery:${followers[0].deliveryId}`).source.batchedInto, batch.batch_id);
    assert.equal(f.store.getAgentTaskForDelivery(followers[0].deliveryId).operationId, headProject.operationId);
    f.send("late arrival");
    assert.equal(f.mailbox.getItems(batch.batch_id).length, 5);
    assert.equal(f.mailbox.prepareBatch(f.head.deliveryId, headProject.operationId).batch_id, batch.batch_id);
    f.mailbox.mark(batch.batch_id, "accepted", { turnId: "turn:batch" });
    for (const delivery of [f.head, ...followers]) {
      const receipt = f.service.getDelivery(delivery.deliveryId);
      assert.equal(receipt.status, "delivered");
      assert.equal(receipt.targetTurnId, "turn:batch");
      assert.equal(receipt.messageCount, 5);
    }
  } finally { await f.close(); }
});

test("shared queue creates one wake operation for a burst and ignores silent notifications", async () => {
  const f = await mailboxFixture();
  try {
    const { createCoordinationDeliveryDomain } = await import("../src/store/coordinationDeliveryDomain.mjs");
    f.send("second"); f.send("third");
    const silent = f.send("FYI", { deliveryIntent: "notification" });
    let wakes = 0;
    const queue = createCoordinationDeliveryDomain(f.store, { core: f.service.collaborationCore, channels: f.service,
      channelMailbox: f.mailbox, effect(kind) { if (kind === "queue.wake") wakes++; }, emitEvent() {} });
    queue.synchronizeChannelDeliveryQueue();
    assert.equal(f.store.listQueuedAgentTasksForSession("session:b").length, 1);
    assert.equal(wakes, 1);
    assert.equal(f.mailbox.shouldWake(silent.delivery.deliveryId), true);
    const project = f.store.listQueuedAgentTasksForSession("session:b")[0];
    f.store.claimAgentTask(project.operationId);
    const batch = f.mailbox.prepareBatch(f.head.deliveryId, project.operationId);
    assert.equal(f.mailbox.getItems(batch.batch_id).length, 4);
    f.mailbox.mark(batch.batch_id, "accepted", { turnId: "turn:one" });
    f.store.updateAgentTask(project.operationId, { status: "completed" });
    f.send("receipt only", { deliveryIntent: "acknowledgement" });
    queue.synchronizeChannelDeliveryQueue();
    assert.equal(f.store.listQueuedAgentTasksForSession("session:b").length, 0);
  } finally { await f.close(); }
});

test("a failed Channel route stays failed on later scans and is excluded from the next batch", async () => {
  const f = await unifiedMailboxFixture();
  try {
    const { createCoordinationDeliveryDomain } = await import("../src/store/coordinationDeliveryDomain.mjs");
    const resolve = f.service.resolveDeliveryRoute.bind(f.service);
    let failures = 0;
    f.service.resolveDeliveryRoute = id => {
      if (id === f.head.deliveryId) {
        failures++;
        throw Object.assign(new Error("recipient removed"), {code:"CHANNEL_REVOKED"});
      }
      return resolve(id);
    };
    const queue = createCoordinationDeliveryDomain(f.store, {core:f.service.collaborationCore,
      channels:f.service, channelMailbox:f.mailbox, effect() {}, emitEvent() {}});
    queue.synchronizeChannelDeliveryQueue();
    queue.synchronizeChannelDeliveryQueue();
    assert.equal(failures, 1);
    assert.equal(f.service.getDelivery(f.head.deliveryId).lastError, "recipient removed");
    const pending = f.unified.rows("session:b");
    assert.equal(pending.pendingCount, 0);
    assert.equal(pending.messages.length, 0);
    const [failed] = f.unified.rows("session:b", {filter:"abnormal"}).messages;
    assert.equal(failed.state, "failed");
    assert.equal(failed.errorMessage, "recipient removed");
    assert.equal(f.service.listPendingDeliveries().length, 0);
    assert.equal(f.service.claimDelivery(f.head.deliveryId), null);
    const next = f.send("a different message").delivery;
    const {queued} = queue.synchronizeChannelDeliveryQueue();
    assert.equal(queued.length, 1);
    const batch = f.mailbox.prepareBatch(next.deliveryId, queued[0].operationId);
    assert.deepEqual(f.mailbox.getItems(batch.batch_id).map(item => item.delivery.deliveryId), [next.deliveryId]);
    assert.equal(f.service.getDelivery(f.head.deliveryId).status, "failed");
    assert.equal(failures, 1);
  } finally { await f.close(); }
});

test("latest history and cursor pages preserve insertion order even at identical timestamps", async () => {
  const f = await mailboxFixture();
  try {
    for (let i = 0; i < 112; i++) f.send(`message ${i}`);
    const page = f.service.listMessagePage(f.channelId, "session:b", { limit: 100 });
    assert.equal(page.messages.length, 100);
    assert.equal(page.messages[0].body, "message 12");
    assert.equal(page.messages.at(-1).body, "message 111");
    assert.equal(page.hasMore, true);
    const previous = f.service.listMessagePage(f.channelId, "session:a", { beforeCursor: page.beforeCursor, limit: 100 });
    assert.equal(previous.messages.length, 13);
    assert.equal(previous.messages[0].body, "first");
    assert.equal(previous.hasMore, false);
    const next = f.service.listMessagePage(f.channelId, "session:a", { afterCursor: previous.afterCursor, limit: 100 });
    assert.deepEqual(next.messages.map(m => m.messageId), page.messages.map(m => m.messageId));
    assert.equal(f.service.getDelivery(f.head.deliveryId).status, "pending");
    assert.throws(() => f.service.listMessagePage(f.channelId, "session:a", { beforeCursor: "bad" }), { code: "INVALID_CHANNEL_CURSOR" });
    assert.throws(() => f.service.sendMessage({ channelId: f.channelId, senderSessionId: "session:a", body: "first",
      idempotencyKey: "batch:first", deliveryIntent: "notification" }), { code: "CHANNEL_IDEMPOTENCY_CONFLICT" });
  } finally { await f.close(); }
});

test("batch boundaries honor user queue barriers, byte budgets and recipient binding changes", async () => {
  const f = await mailboxFixture({ maxBytes: 5000 });
  try {
    const project = f.enqueue();
    f.service.clock = () => "2026-08-31T12:00:02.000Z";
    f.store.enqueueAgentTask({ operationId: "user:barrier", agentId: "agent:b", sessionId: "session:b",
      kind: "user", priority: 0, text: "user", createdAt: "2026-08-31T12:00:01.000Z" });
    f.send("after user");
    const batch = f.mailbox.prepareBatch(f.head.deliveryId, project.operationId);
    assert.equal(f.mailbox.getItems(batch.batch_id).length, 1);
    f.mailbox.mark(batch.batch_id, "accepted", { turnId: "turn:first" });
    f.store.updateAgentTask("user:barrier", { status: "completed" });
    const second = f.mailbox.listWakeDeliveries(100)[0];
    const secondProject = f.enqueue(second);
    f.send("large ".repeat(2000));
    const secondBatch = f.mailbox.prepareBatch(second.deliveryId, secondProject.operationId);
    assert.equal(f.mailbox.getItems(secondBatch.batch_id).length, 1);
  } finally { await f.close(); }
  const g = await mailboxFixture();
  try {
    const project = g.enqueue();
    const version = g.store.getLogicalSession("session:b").routingVersion;
    g.store.db.run("UPDATE logical_sessions SET routing_version=routing_version+1 WHERE logical_session_id='session:b'");
    g.store.db.run("UPDATE provider_thread_bindings SET routing_version=routing_version+1 WHERE logical_session_id='session:b' AND state='active'");
    const next = g.send("new binding", { resourceContext: { recipient: { routingVersion: 999 } } });
    assert.equal(next.message.resourceContext.recipient.routingVersion, version + 1);
    const batch = g.mailbox.prepareBatch(g.head.deliveryId, project.operationId);
    assert.equal(g.mailbox.getItems(batch.batch_id).length, 1);
  } finally { await g.close(); }
});

test("Provider-neutral batch dispatch shares one turn, retains provenance and blocks uncertain replay", async () => {
  const f = await mailboxFixture();
  try {
    const { createSessionChannelDeliveryOperation } = await import("../src/application/sessionChannelDeliveryOperation.mjs");
    const second = f.send("补充：采用新接口");
    f.store.db.run("UPDATE sessions SET status='completed' WHERE id='session:b'");
    const project = f.enqueue(); f.store.claimAgentTask(project.operationId);
    let calls = 0;
    const route = f.service.resolveDeliveryRoute(f.head.deliveryId);
    const operation = createSessionChannelDeliveryOperation({ store: projectWorkspaceTestStore(f.store), sessionChannelService: f.service,
      channelMailbox: f.mailbox, now: f.service.clock, resumeSession: async () => {},
      readySession: reference => ({ reference }),
      sendMessage: async (sessionId, text, source, options) => {
        calls++;
        assert.deepEqual(options.activeAdmission.reference, route);
        assert.equal(sessionId, "session:b");
        assert.match(text, /来源 Session：session:a/);
        assert.ok(text.includes(second.message.messageId));
        assert.equal(source.messageIds.length, 2);
        assert.equal(source.channelDeliveryId, f.head.deliveryId);
        assert.equal(source.deliveryId, undefined);
        return { result: { turn: { id: "provider:turn" } } };
      } });
    const delivered = await operation.dispatchSessionChannelDelivery(f.head.deliveryId);
    assert.equal(calls, 1);
    assert.equal(delivered.targetTurnId, "provider:turn");
    assert.equal(f.service.getDelivery(second.delivery.deliveryId).targetTurnId, "provider:turn");
  } finally { await f.close(); }
  const g = await mailboxFixture();
  try {
    const { createSessionChannelDeliveryOperation } = await import("../src/application/sessionChannelDeliveryOperation.mjs");
    const project = g.enqueue(); g.store.claimAgentTask(project.operationId);
    let calls = 0;
    const operation = createSessionChannelDeliveryOperation({ store: projectWorkspaceTestStore(g.store), sessionChannelService: g.service,
      channelMailbox: g.mailbox, now: g.service.clock, resumeSession: async () => {},
      sendMessage: async () => { calls++; throw new Error("connection lost after submission"); } });
    assert.equal((await operation.dispatchSessionChannelDelivery(g.head.deliveryId)).status, "delivering");
    assert.equal(g.mailbox.getBatchForDelivery(g.head.deliveryId).status, "unknown");
    assert.equal(g.mailbox.listWakeDeliveries(100).length, 0);
    await assert.rejects(operation.dispatchSessionChannelDelivery(g.head.deliveryId), { code: "COLLABORATION_DELIVERY_OUTCOME_UNKNOWN" });
    assert.equal(calls, 1);
  } finally { await g.close(); }
});

test("restart recovery never resends a batch without a Provider receipt", async () => {
  const f = await mailboxFixture();
  try {
    const project = f.enqueue(); f.store.claimAgentTask(project.operationId);
    const batch = f.mailbox.prepareBatch(f.head.deliveryId, project.operationId);
    f.mailbox.mark(batch.batch_id, "dispatching");
    f.mailbox.recoverInterruptedBatches();
    assert.equal(f.mailbox.getBatchForDelivery(f.head.deliveryId).status, "unknown");
    assert.equal(f.store.getAgentTask(project.operationId).status, "failed");
    assert.equal(f.mailbox.listWakeDeliveries(100).length, 0);
  } finally { await f.close(); }
});

test("quiet window has a durable maximum wait and a busy recipient does not freeze membership", async () => {
  const f = await mailboxFixture();
  try {
    const project = f.enqueue();
    for (let second = 1; second <= 4; second++) {
      f.advance(1000);
      f.service.clock = () => new Date(Date.parse("2026-08-31T12:00:00Z") + second * 1000).toISOString();
      f.send(`update ${second}`);
    }
    assert.equal(f.mailbox.waitMs(f.head.deliveryId, project.operationId), 1000);
    f.advance(1000);
    assert.equal(f.mailbox.waitMs(f.head.deliveryId, project.operationId), 0);
    const { createSessionChannelDeliveryOperation } = await import("../src/application/sessionChannelDeliveryOperation.mjs");
    f.store.upsertSessionTurn({ sessionId: "session:b", bindingId: f.store.getLogicalSession("session:b").activeBinding.bindingId,
      routingVersion: 1, turnId: "active:turn", executionStatus: "running" });
    const operation = createSessionChannelDeliveryOperation({ store: projectWorkspaceTestStore(f.store), sessionChannelService: f.service,
      channelMailbox: f.mailbox, now: f.service.clock, sendMessage: async () => { throw new Error("must not send"); } });
    assert.equal((await operation.dispatchSessionChannelDelivery(f.head.deliveryId)).status, "queued");
    assert.equal(f.mailbox.getBatchForDelivery(f.head.deliveryId), null);
  } finally { await f.close(); }
});

test("revocation is rechecked for a frozen batch and restart reconciles an accepted turn receipt", async () => {
  const f = await mailboxFixture();
  try {
    const project = f.enqueue(); f.store.claimAgentTask(project.operationId);
    const batch = f.mailbox.prepareBatch(f.head.deliveryId, project.operationId);
    f.mailbox.mark(batch.batch_id, "dispatching");
    f.store.updateAgentTask(project.operationId, { targetTurnId: "turn:accepted" });
    f.mailbox.recoverInterruptedBatches();
    assert.equal(f.service.getDelivery(f.head.deliveryId).targetTurnId, "turn:accepted");
    assert.equal(f.mailbox.getBatchForDelivery(f.head.deliveryId).status, "accepted");
    f.service.revokeChannel(f.channelId, "session:a", "stop");
    assert.throws(() => f.service.resolveDeliveryRoute(f.head.deliveryId), { code: "CHANNEL_NOT_ACTIVE" });
  } finally { await f.close(); }
});

test("a late Provider receipt reconciles an uncertain batch without submitting again", async () => {
  const f = await mailboxFixture();
  try {
    const project = f.enqueue(); f.store.claimAgentTask(project.operationId);
    const batch = f.mailbox.prepareBatch(f.head.deliveryId, project.operationId);
    f.mailbox.mark(batch.batch_id, "unknown", { error: "lost receipt" });
    f.store.updateAgentTask(project.operationId, { status: "failed", lastError: "lost receipt" });
    f.mailbox.reconcileUncertainBatches();
    assert.equal(f.mailbox.getBatchForDelivery(f.head.deliveryId).status, "unknown");
    f.store.getMessageDelivery = () => ({ providerTurnId: "late:turn", sessionId: "session:b", bindingId: "binding" });
    f.store.getSessionTurn = () => ({ status: "completed" });
    f.mailbox.reconcileUncertainBatches();
    assert.equal(f.mailbox.getBatchForDelivery(f.head.deliveryId).status, "accepted");
    assert.equal(f.store.getAgentTask(project.operationId).status, "completed");
    assert.equal(f.service.getDelivery(f.head.deliveryId).targetTurnId, "late:turn");
    assert.equal(f.service.listMessagePage(f.channelId, "session:a").pendingCount, 0);
  } finally { await f.close(); }
});

test("restart requeues a prepared batch that was never submitted, with frozen membership", async () => {
  const f = await mailboxFixture();
  try {
    const project = f.enqueue(); f.store.claimAgentTask(project.operationId);
    const batch = f.mailbox.prepareBatch(f.head.deliveryId, project.operationId);
    f.send("next batch");
    f.mailbox.recoverInterruptedBatches();
    assert.equal(f.store.getAgentTask(project.operationId).status, "queued");
    assert.equal(f.mailbox.getBatchForDelivery(f.head.deliveryId).status, "prepared");
    assert.equal(f.mailbox.prepareBatch(f.head.deliveryId, project.operationId).batch_id, batch.batch_id);
    assert.equal(f.mailbox.getItems(batch.batch_id).length, 1);
  } finally { await f.close(); }
});

test("a large Channel backlog cannot hide another mailbox or monopolize its recipient", async () => {
  const f = await mailboxFixture();
  try {
    for (let i = 0; i < 505; i++) f.send(`backlog ${i}`);
    const core = f.service.collaborationCore;
    f.store.createWorkerSession({ id: "session:c", projectId: "work:channel", title: "Session_c", mainAgentId: "agent:a" });
    f.store.createSession({ id: "session:c", title: "Session_c", agentId: "agent:a", sessionKind: "worker",
      projectId: "work:channel", workerSessionId: "session:c", cwd: f.directory });
    f.store.createLogicalSessionRoute({ logicalSessionId: "session:c", legacySessionId: "session:c",
      providerThreadId: "provider:c", providerSessionId: "provider:c", providerId: "another-provider",
      boundCwd: f.directory, sessionName: "Session_c" });
    core.bindSession({ agentId: "agent:a", sessionId: "session:c" });
    const request = f.service.requestChannel({ requestingSessionId: "session:c", recipientSessionId: "session:b",
      body: "other mailbox", idempotencyKey: "other:mailbox" });
    const confirmed = request.channel;
    const heads = f.mailbox.listWakeDeliveries(2);
    assert.equal(heads.length, 2);
    const nextPage = f.mailbox.listWakeDeliveries(1, heads[0].wakeSequence);
    assert.deepEqual(nextPage.map(row => row.deliveryId), [heads[1].deliveryId]);
    const project = f.enqueue();
    f.advance(6000);
    f.store.claimAgentTask(project.operationId);
    const batch = f.mailbox.prepareBatch(f.head.deliveryId, project.operationId);
    f.mailbox.mark(batch.batch_id, "accepted", { turnId: "first:batch" });
    f.store.updateAgentTask(project.operationId, { status: "completed" });
    const { createCoordinationDeliveryDomain } = await import("../src/store/coordinationDeliveryDomain.mjs");
    const queue = createCoordinationDeliveryDomain(f.store, { core: f.service.collaborationCore, channels: f.service,
      channelMailbox: f.mailbox, effect(kind) {  }, emitEvent() {} });
    queue.synchronizeChannelDeliveryQueue();
    const queued = f.store.listQueuedAgentTasksForSession("session:b");
    assert.equal(queued.length, 2);
    assert.equal(queued[0].source.channelId, confirmed.channelId);
  } finally { await f.close(); }
});

async function unifiedMailboxFixture() {
  const f = await mailboxFixture();
  const { SessionMailboxService } = await import("../src/application/sessionMailboxService.mjs");
  const wakes = [], changes = [], events = [];
  const unified = new SessionMailboxService({ store: f.store, channelService: f.service, channelMailbox: f.mailbox,
    wake: (...args) => wakes.push(args), changed: id => changes.push(id), workEvent: (...args) => events.push(args),
    validateExternal: (row, auth) => {
      if (row.source_type !== "automation" && (auth.ownerLogicalSessionId !== row.recipient_session_id || auth.sourceId !== row.source_id)) {
        throw Object.assign(new Error("scope"), { code: "MAILBOX_EVENT_SCOPE_REQUIRED" });
      }
    },
    clock: f.service.clock });
  f.mailbox.sessionMailbox = unified;
  const activeTurn = () => {
    const route = f.store.getLogicalSession("session:b");
    f.store.upsertSessionTurn({ sessionId: "session:b", bindingId: route.activeBinding.bindingId,
      routingVersion: route.routingVersion, turnId: "active:turn", executionStatus: "running" });
    return route.activeBinding.bindingId;
  };
  return { ...f, unified, wakes, changes, events, activeTurn,
    mailboxId: `mailbox:${f.service.listMessages(f.channelId, "session:a")[0].messageId}` };
}

test("unified inbox indexes originals, separates read from delivery and protects recipient scope", async () => {
  const f = await unifiedMailboxFixture();
  try {
    const page = f.unified.rows("session:b");
    assert.equal(page.pendingCount, 1); assert.equal(page.unreadCount, 1);
    assert.equal(page.messages[0].body, undefined);
    assert.equal(f.unified.get("session:b", f.mailboxId).body, "first");
    assert.throws(() => f.unified.get("session:a", f.mailboxId), { code: "MAILBOX_MESSAGE_NOT_FOUND" });
    f.unified.mutate("session:b", f.mailboxId, "read");
    assert.equal(f.unified.summary("session:b").unreadCount, 0);
    assert.equal(f.unified.summary("session:b").pendingCount, 1);
    assert.equal(f.service.getDelivery(f.head.deliveryId).status, "pending");
    f.unified.mutate("session:b", f.mailboxId, "ignore");
    assert.equal(f.unified.summary("session:b").pendingCount, 0);
    assert.equal(f.mailbox.listWakeDeliveries(100).length, 0);
  } finally { await f.close(); }
});

test("paused mailbox allows one explicitly selected later message without claiming earlier mail", async () => {
  const f = await unifiedMailboxFixture();
  try {
    const project = f.enqueue();
    const later = f.send("later request");
    f.unified.setPaused("session:b", true, false);
    assert.throws(() => f.unified.setPaused("session:b", false, false), { code:"MAILBOX_SETTINGS_CHANGED" });
    assert.equal(f.unified.canDispatchOperation(project), false);
    f.activeTurn();
    assert.throws(() => f.unified.adopt("session:b", [f.mailboxId]), { code: "MAILBOX_PAUSED" });
    f.unified.mutate("session:b", `mailbox:${later.message.messageId}`, "process");
    const heads = f.mailbox.listWakeDeliveries(100);
    assert.equal(heads[0].deliveryId, later.delivery.deliveryId);
    assert.equal(f.mailbox.findQueuedHead(f.service.getDeliveryEnvelope(later.delivery.deliveryId), "session:b"), null);
    const selected = f.enqueue(later.delivery);
    assert.equal(f.unified.canDispatchOperation(selected), true);
    const batch = f.mailbox.prepareBatch(later.delivery.deliveryId, selected.operationId);
    assert.equal(f.mailbox.getItems(batch.batch_id).length, 1);
    assert.equal(f.service.getDelivery(f.head.deliveryId).status, "pending");
    assert.throws(() => f.unified.mutate("session:b", `mailbox:${later.message.messageId}`, "ignore"), { code: "MAILBOX_MESSAGE_ALREADY_CLAIMED" });
  } finally { await f.close(); }
});

test("adoption is atomic, idempotent within the active turn and never creates another execution", async () => {
  const f = await unifiedMailboxFixture();
  try {
    assert.throws(() => f.unified.adopt("session:b", [f.mailboxId]), { code: "MAILBOX_ACTIVE_TURN_REQUIRED" });
    const project = f.enqueue(); f.activeTurn();
    const result = f.unified.adopt("session:b", [f.mailboxId]);
    assert.equal(result.turnId, "active:turn"); assert.match(result.messages[0].trustedContent, /来源 Session：session:a/);
    assert.equal(f.store.getAgentTask(project.operationId).status, "cancelled");
    assert.equal(f.service.getDelivery(f.head.deliveryId).targetTurnId, "active:turn");
    assert.equal(f.mailbox.listWakeDeliveries(100).length, 0);
    assert.equal(f.unified.adopt("session:b", [f.mailboxId]).turnId, "active:turn");
    const second = f.send("still pending");
    assert.throws(() => f.unified.adopt("session:b", [`mailbox:${second.message.messageId}`, "missing"]));
    assert.equal(f.service.getDelivery(second.delivery.deliveryId).status, "pending");
    assert.equal(f.unified.get("session:b", `mailbox:${second.message.messageId}`).state, "pending");
  } finally { await f.close(); }
});

test("mailbox tools revalidate exact Session actor and active Provider binding", async () => {
  const f = await unifiedMailboxFixture();
  try {
    const { callSessionMailboxTool } = await import("../src/application/sessionMailboxDynamicTools.mjs");
    const binding = f.store.getLogicalSession("session:b").activeBinding.bindingId;
    const resolve = sessionToolTestAuthority(f.store);
    const input = { actorId: "agent:b", evidence: { kind: "session-binding", sessionId: "session:b", providerBindingId: binding },
      tool: "corptie_mailbox_list", arguments: {} };
    const service = { store: projectWorkspaceTestStore(f.store) };
    assert.equal((await callSessionMailboxTool(service, resolve(input))).pendingCount, 1);
    assert.equal(resolve({ ...input, actorId: "agent:a" }).metadata.roleId, "agent:b");
    assert.throws(() => resolve({ ...input, evidence: { ...input.evidence, providerBindingId: "stale" } }), { code: "SESSION_TOOL_SCOPE_REQUIRED" });
    await assert.rejects(() => callSessionMailboxTool(service, resolve({ ...input, tool: "corptie_mailbox_get", arguments: { messageId: "missing" } })), { code: "MAILBOX_MESSAGE_NOT_FOUND" });
  } finally { await f.close(); }
});

test("external notifications persist without waking and manual processing uses the existing queue", async () => {
  const f = await unifiedMailboxFixture();
  try {
    const input = { recipientSessionId: "session:b", sourceType: "background", sourceId: "background:one",
      body: "Result available", authorization: { ownerLogicalSessionId: "session:b", sourceId: "background:one" }, idempotencyKey: "done" };
    const message = f.unified.receiveEvent(input);
    assert.equal(f.wakes.length, 1); assert.equal(message.intent, "notification");
    assert.equal(f.unified.receiveEvent(input).messageId, message.messageId);
    assert.throws(() => f.unified.receiveEvent({ ...input, recipientSessionId: "session:a" }), { code: "MAILBOX_EVENT_SCOPE_REQUIRED" });
    f.unified.setPaused("session:b", true);
    f.unified.mutate("session:b", message.messageId, "process");
    const registered = [];
    await f.unified.syncQueuedOperations((...args) => registered.push(args));
    const operation = f.store.getAgentTask(registered[0][1]);
    assert.equal(operation.priority, 90);
    assert.equal(operation.source.mailboxMessageId, message.messageId);
    assert.equal(f.unified.canDispatchOperation(operation), true);
    assert.equal(f.unified.summary("session:b").pendingCount, 2);
  } finally { await f.close(); }
});

test("automation index retains execution ownership and adoption does not steal turn settlement", async () => {
  const f = await unifiedMailboxFixture();
  try {
    const input = { operationId: "scheduled:one", sessionId: "session:b", agentId: "agent:b", kind: "user", priority: 75,
      text: "automation request", source: { type: "scheduled_session_task", automationId: "automation:one", scheduledRunId: "run:one" }, createdAt: f.service.clock() };
    const first = f.unified.enqueueExternalOperation(input);
    assert.equal(f.unified.enqueueExternalOperation(input).inserted, false);
    assert.equal(f.unified.rows("session:b", { sourceType: "automation" }).messages.length, 1);
    f.activeTurn();
    f.unified.adopt("session:b", [`mailbox:${input.operationId}`]);
    assert.equal(f.store.getAgentTask(first.task.operationId).targetTurnId, null);
    assert.equal(f.events[0][0], "AgentWorkStarted");
    f.unified.settleAdopted("session:b", "active:turn", "completed");
    assert.equal(f.events[1][0], "AgentWorkCompleted");
    const binding = f.store.getLogicalSession("session:b").activeBinding.bindingId;
    f.store.upsertSessionTurn({ sessionId: "session:b", bindingId: binding, routingVersion: 1,
      turnId: "active:turn", executionStatus: "completed" });
    assert.equal(f.unified.get("session:b", `mailbox:${input.operationId}`).executionStatus, "completed");
    f.store.upsertTimelineItemProjection("session:b", { id: "processed:tool", turnId: "active:turn",
      bindingId: binding, type: "commandExecution", text: "read verification log", status: "completed" });
    const detail = f.unified.get("session:b", `mailbox:${input.operationId}`);
    assert.equal(detail.processingSessionId, "session:b");
    assert.equal(detail.processingItemId, "processed:tool");
    assert.equal(f.unified.rows("session:b", { filter: "all", sourceType: "automation" }).messages[0].processingItemId, undefined);
  } finally { await f.close(); }
});

test("mailbox rechecks revoked sources at adoption and before execution", async () => {
  const f = await unifiedMailboxFixture();
  try {
    f.activeTurn();
    f.service.revokeChannel(f.channelId, "session:a", "stop");
    assert.throws(() => f.unified.adopt("session:b", [f.mailboxId]), { code: "CHANNEL_NOT_ACTIVE" });
    const { task } = f.unified.enqueueExternalOperation({ operationId: "external:revoked", sessionId: "session:b", agentId: "agent:b",
      kind: "user", priority: 50, text: "action", source: { type: "scheduled_session_task" } });
    f.unified.validateExternal = () => { throw Object.assign(new Error("revoked"), { code: "AUTHORIZATION_REVOKED" }); };
    assert.throws(() => f.unified.validateOperation(task), { code: "AUTHORIZATION_REVOKED" });
  } finally { await f.close(); }
});

test("mailbox HTTP isolates local-user management from Session tool callers", async () => {
  const f = await unifiedMailboxFixture();
  try {
    const { handleSessionMailboxHttp } = await import("../src/application/sessionMailboxHttpApi.mjs");
    const invoke = (path, { method = "GET", headers = {}, input = {}, preview = false } = {}) => new Promise(resolve => {
      assert.equal(handleSessionMailboxHttp({ request: { method, headers, socket: { remoteAddress: "127.0.0.1" } }, response: {},
        url: new URL(path, "http://localhost"), service: f.unified, preview,
        sendJson: (_, status, body) => resolve({ status, body }), readJson: async () => input }), true);
    });
    assert.equal((await invoke("/sessions/session%3Ab/mailbox")).body.pendingCount, 1);
    assert.equal((await invoke("/sessions/session%3Ab/mailbox", { headers: { origin: "https://untrusted" } })).status, 403);
    assert.equal((await invoke("/sessions/session%3Ab/mailbox/settings", { method: "POST", input: { paused: true }, preview: true })).status, 403);
    assert.equal((await invoke("/sessions/session%3Ab/mailbox/settings", { method: "POST", input: { paused: true } })).body.paused, true);
  } finally { await f.close(); }
});

test("mailbox summaries keep Emoji valid and show uncertain external dispatch without replay", async () => {
  const f = await unifiedMailboxFixture();
  try {
    const result = f.unified.enqueueExternalOperation({ operationId: "mailbox:unicode", sessionId: "session:b", agentId: "agent:b",
      kind: "user", priority: 50, text: "a".repeat(239) + "🐈" + "tail", source: { type: "scheduled_session_task" } });
    const messageId = result.task.source.mailboxMessageId;
    assert.equal(f.unified.get("session:b", messageId).preview.isWellFormed(), true);
    f.store.updateAgentTask(result.task.operationId, { status: "failed", source: { ...result.task.source, mailboxDispatchAttempted: true } });
    const message = f.unified.get("session:b", messageId);
    assert.equal(message.state, "unknown"); assert.equal(message.canHandle, false);
    assert.equal(f.unified.rows("session:b", { filter: "abnormal" }).messages.length, 1);
  } finally { await f.close(); }
});

test('cancelling a prior run does not disable new mailbox instructions; pause and archive still apply',async()=>{
 const f=await unifiedMailboxFixture();
 try{
  const project=f.enqueue();f.store.db.run("UPDATE sessions SET status='cancelled' WHERE id='session:b'");
  assert.equal(f.unified.dispatchDecision(project).allowed,true);
  f.unified.setPaused('session:b',true);
  assert.equal(f.unified.dispatchDecision(project).code,'MAILBOX_PAUSED');
  f.unified.mutate('session:b',f.mailboxId,'process');assert.equal(f.unified.dispatchDecision(project).allowed,true);
  f.store.db.run("UPDATE sessions SET archived=1 WHERE id='session:b'");
  assert.equal(f.unified.dispatchDecision(project).code,'RECIPIENT_SESSION_ARCHIVED');
  const missing={...project,source:{...project.source,mailboxMessageId:'mailbox:missing'}};
  assert.equal(f.unified.dispatchDecision(missing).code,'MAILBOX_MESSAGE_NOT_FOUND');
 }finally{await f.close();}
});

test('restart registers paused mailbox work so it can report reasons, and pages past 500 blocked rows',async()=>{
 const f=await unifiedMailboxFixture();
 try{
  f.unified.setPaused('session:b',true);
  for(let i=0;i<505;i++) f.unified.receiveEvent({recipientSessionId:'session:b',sourceType:'background',sourceId:`source:${i}`,
   body:'Instruction',intent:'action_required',idempotencyKey:`key:${i}`,authorization:{ownerLogicalSessionId:'session:b',sourceId:`source:${i}`}});
  const ids=new Set(),register=(_session,id)=>ids.add(id);
  await f.unified.syncQueuedOperations(register);assert.equal(ids.size,500);
  await f.unified.syncQueuedOperations(register);assert.equal(ids.size,505);
  const first=f.store.getAgentTask([...ids][0]);assert.equal(f.unified.dispatchDecision(first).code,'MAILBOX_PAUSED');
 }finally{await f.close();}
});

test("one idle mailbox batch accepts multiple authorized senders and preserves every source", async () => {
  const f = await mailboxFixture();
  try {
    f.store.createWorkerSession({ id: "session:c", projectId: "work:channel", title: "Session_c", mainAgentId: "agent:a" });
    f.store.createSession({ id:"session:c",title:"Session_c",agentId:"agent:a",sessionKind:"worker",projectId:"work:channel",workerSessionId:"session:c",cwd:f.directory });
    f.store.createLogicalSessionRoute({logicalSessionId:"session:c",legacySessionId:"session:c",providerThreadId:"provider:c",providerSessionId:"provider:c",providerId:"another-provider",boundCwd:f.directory,sessionName:"Session_c"});
    f.service.collaborationCore.bindSession({agentId:"agent:a",sessionId:"session:c"});
    const request=f.service.requestChannel({requestingSessionId:"session:c",recipientSessionId:"session:b",body:"second independent result",idempotencyKey:"multi-source"});
    assert.equal(request.status, "sent");
    const project=f.enqueue();f.advance(6000);f.store.claimAgentTask(project.operationId);
    const batch=f.mailbox.prepareBatch(f.head.deliveryId,project.operationId),items=f.mailbox.getItems(batch.batch_id);
    assert.equal(items.length,2);
    assert.deepEqual(new Set(items.map(item=>item.message.senderSessionId)),new Set(["session:a","session:c"]));
    assert.equal(new Set(items.map(item=>item.channel.channelId)).size,2);
    f.mailbox.mark(batch.batch_id,"accepted",{turnId:"turn:multi-source"});
    assert.ok(items.every(item=>f.service.getDelivery(item.delivery.deliveryId).targetTurnId==="turn:multi-source"));
  } finally {await f.close();}
});

test("Channel question and pending dispatch report share one adopted turn",async()=>{
 const f=await mailboxFixture();
 try{
  const {SessionMailboxService}=await import('../src/application/sessionMailboxService.mjs');
  const unified=new SessionMailboxService({store:f.store,channelService:f.service});f.mailbox.sessionMailbox=unified;
  const report=unified.receiveEvent({recipientSessionId:'session:b',sourceType:'background',sourceId:'dispatch:test',body:'child delivered result',intent:'response_required',idempotencyKey:'mixed:test',authorization:{ownerLogicalSessionId:'session:b',sourceId:'dispatch:test',purpose:'parent_report'}});
  const project=f.enqueue();const batch=f.mailbox.prepareBatch(f.head.deliveryId,project.operationId);
  const text=f.mailbox.prepareMixedReports(batch,'Channel question');
  assert.match(text,/child delivered result/);
  assert.equal(f.mailbox.mixedReports(batch).length,1);
  assert.equal(f.mailbox.prepareMixedReports(batch,'Channel question'),text);
  f.mailbox.mark(batch.batch_id,'accepted',{turnId:'turn:mixed'});
  assert.equal(unified.raw('session:b',report.messageId).adopted_turn_id,'turn:mixed');
 }finally{await f.close();}
});

test("mixed reports stay frozen until the original batch receives a receipt",async()=>{
 const f=await mailboxFixture();
 try{
  const {SessionMailboxService}=await import('../src/application/sessionMailboxService.mjs');
  const inbox=new SessionMailboxService({store:f.store,channelService:f.service});f.mailbox.sessionMailbox=inbox;
  const report=inbox.receiveEvent({recipientSessionId:'session:b',sourceType:'background',sourceId:'dispatch:recovery',body:'result',intent:'response_required',idempotencyKey:'recovery',authorization:{ownerLogicalSessionId:'session:b',sourceId:'dispatch:recovery',purpose:'parent_report'}});
  const reportOp=inbox.raw('session:b',report.messageId).operation_id;
  const project=f.enqueue(),batch=f.mailbox.prepareBatch(f.head.deliveryId,project.operationId);
  f.mailbox.prepareMixedReports(batch,'question');
  f.mailbox.mark(batch.batch_id,'unknown',{error:'no receipt'});
  assert.equal(f.store.getAgentTask(reportOp).status,'cancelled');
  assert.equal(inbox.raw('session:b',report.messageId).disposition,'pending');
  f.mailbox.mark(batch.batch_id,'accepted',{turnId:'late:receipt'});
  assert.equal(inbox.raw('session:b',report.messageId).adopted_turn_id,'late:receipt');
 }finally{await f.close();}
});

test("a failed Channel batch cannot requeue an attached report", async () => {
  const f = await mailboxFixture();
  try {
    const {SessionMailboxService} = await import("../src/application/sessionMailboxService.mjs");
    const inbox = new SessionMailboxService({store:f.store,channelService:f.service});
    f.mailbox.sessionMailbox = inbox;
    const report = inbox.receiveEvent({recipientSessionId:"session:b",sourceType:"background",sourceId:"dispatch:failed",
      body:"result",intent:"response_required",idempotencyKey:"failed-batch",
      authorization:{ownerLogicalSessionId:"session:b",sourceId:"dispatch:failed",purpose:"parent_report"}});
    const reportOp = inbox.raw("session:b", report.messageId).operation_id;
    const batch = f.mailbox.prepareBatch(f.head.deliveryId, f.enqueue().operationId);
    f.mailbox.prepareMixedReports(batch, "question");
    assert.equal(f.mailbox.mixedReports(batch).length, 1);
    f.mailbox.mark(batch.batch_id, "failed", {error:"recipient rejected"});
    assert.equal(f.store.getAgentTask(reportOp).status, "failed");
    assert.equal(f.store.getAgentTask(reportOp).lastError, "recipient rejected");
    assert.equal(f.mailbox.listWakeDeliveries(100).length, 0);
  } finally { await f.close(); }
});

test('child completion and status reports enter the parent mailbox',async t=>{
 const f=await childFixture(t);
 for(const messageKind of ['message','update'])for(const deliveryIntent of ['action_required','response_required','notification','acknowledgement']){
  const result=f.service.requestChannel({...f.input,messageKind,deliveryIntent,idempotencyKey:`quiet:${messageKind}:${deliveryIntent}`});
  assert.equal(result.status,'sent');
 }
 assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_mailbox_messages WHERE recipient_session_id='session:a'").n,8);
 const question=f.service.requestChannel({...f.input,idempotencyKey:'essential-question'});assert.equal(question.status,'sent');
 const quiet=f.service.sendMessage({channelId:question.channel.channelId,senderSessionId:'session:child',body:'已完成',idempotencyKey:'quiet:active'});
 assert.ok(quiet.message.messageId);
 const parentQuestion=f.service.sendMessage({channelId:question.channel.channelId,senderSessionId:'session:a',messageKind:'question',body:'必要接口参数是什么',idempotencyKey:'parent-question'});
 const answer=f.service.sendMessage({channelId:question.channel.channelId,senderSessionId:'session:child',body:'参数值为一',inReplyToMessageId:parentQuestion.message.messageId,idempotencyKey:'essential-answer'});
 assert.ok(answer.message.messageId);
});

test("mailbox receipt survives a missing consumer and a retry links exactly one operation", async t => {
  const { store } = await childFixture(t);
  const { SessionMailboxService } = await import("../src/application/sessionMailboxService.mjs");
  const mailbox = new SessionMailboxService({store});
  const input = {recipientSessionId:"session:a",sourceType:"background",sourceId:"test:offline",
    body:"Read this later",intent:"response_required",idempotencyKey:"offline",
    authorization:{ownerLogicalSessionId:"session:a",sourceId:"test:offline"}};
  const consume = mailbox.attachPendingOperation.bind(mailbox);
  mailbox.attachPendingOperation = () => {};
  const receipt = mailbox.receiveEvent(input);
  assert.equal(mailbox.raw("session:a",receipt.messageId).operation_id,null);
  assert.equal(mailbox.get("session:a",receipt.messageId).body,input.body);
  assert.equal(mailbox.receiveEvent(input).messageId,receipt.messageId);
  mailbox.attachPendingOperation = consume;
  mailbox.recoverPendingOperations();
  const operationId = mailbox.raw("session:a",receipt.messageId).operation_id;
  assert.equal(store.getAgentTask(operationId).text,input.body);
  mailbox.recoverPendingOperations();
  assert.equal(mailbox.raw("session:a",receipt.messageId).operation_id,operationId);
});

test("a paused parent with no active Provider receives both Channel messages in order", async t => {
  const f = await childFixture(t);
  const { SessionMailboxService } = await import("../src/application/sessionMailboxService.mjs");
  const mailbox = new SessionMailboxService({ store: f.store, channelService: f.service });
  mailbox.setPaused("session:a", true);
  f.store.db.run("UPDATE provider_thread_bindings SET state='invalid' WHERE logical_session_id='session:a'");
  for (const body of ["first", "second"]) {
    const result = f.service.requestChannel({ ...f.input, body, messageKind: "update", idempotencyKey: body });
    assert.equal(result.status, "sent");
  }
  const rows = mailbox.rows("session:a").messages;
  assert.deepEqual(rows.map(row => row.preview), ["second","first"]);
  assert.equal(mailbox.get("session:a",rows[0].messageId).body, "second");
  assert.equal(mailbox.get("session:a",rows[1].messageId).read, false);
});

test("channel dispatch admits the receipt required by the unified sender before any Provider call", async () => {
  const f = await mailboxFixture();
  try {
    const { createCoordinationDeliveryDomain } = await import("../src/store/coordinationDeliveryDomain.mjs");
    const { messageDomainHandlers } = await import("../src/store/messageDomainCommands.mjs");
    const domain = createCoordinationDeliveryDomain(f.store, { channels: f.service, channelMailbox: f.mailbox });
    f.store.upsertSession({ ...f.store.getSession("session:b"), status: "complete" });
    f.store.claimAgentTask(f.enqueue().operationId);
    const route = f.service.resolveDeliveryRoute(f.head.deliveryId);
    const dispatch = domain.prepareSessionChannelDeliveryDispatch(f.head.deliveryId, route);
    const delivery = f.store.getMessageDelivery(dispatch.metadata.deliveryId);
    assert.equal(delivery.messageId, dispatch.metadata.messageId);
    assert.equal(delivery.attemptCount, 0);
    const claim = () => messageDomainHandlers.beginMessageDispatch(f.store, {
      sessionId: route.providerSessionId, deliveryId: delivery.deliveryId, reference: route, startedAt: f.service.clock()
    });
    assert.equal(claim().allowed, true);
    assert.equal(claim().code, "MESSAGE_DELIVERY_ALREADY_CLAIMED");
  } finally { await f.close(); }
});

test("restart closes only a channel batch with a recorded pre-Provider rejection and frees its session", async () => {
  const f = await mailboxFixture();
  try {
    const { enqueueCoordinationEffect, coordinationEffectHandlers } = await import("../src/store/coordinationEffects.mjs");
    const project = f.enqueue();
    f.store.claimAgentTask(project.operationId);
    const batch = f.mailbox.prepareBatch(f.head.deliveryId, project.operationId);
    f.mailbox.mark(batch.batch_id, "unknown");
    const route = f.service.resolveDeliveryRoute(f.head.deliveryId);
    const effect = enqueueCoordinationEffect(f.store, "channel.delivery",
      { deliveryId: f.head.deliveryId, route, batchId: batch.batch_id }, { deliveryId: f.head.deliveryId });
    const claim = coordinationEffectHandlers.claimCoordinationEffect(f.store, effect.effectId);
    coordinationEffectHandlers.settleCoordinationEffect(f.store, effect.effectId,
      { claimId: claim.claimId, outcome: "unknown", errorCode: "TRANSPORT_CLOSED" });
    f.mailbox.recoverInterruptedBatches();
    assert.equal(f.store.getAgentTask(project.operationId).status, "running");
    f.store.db.run("UPDATE event_outbox SET last_error='MESSAGE_DELIVERY_NOT_FOUND' WHERE outbox_id=?", [effect.effectId]);
    f.mailbox.recoverInterruptedBatches();
    f.mailbox.recoverInterruptedBatches();
    assert.equal(f.store.getRunningAgentTaskForSession(project.sessionId), null);
    assert.equal(f.store.getAgentTask(project.operationId).executionEvidence.restartRecovery.state, "not_sent");
    assert.equal(f.mailbox.getBatchForDelivery(f.head.deliveryId).status, "failed");
    assert.equal(f.service.getDelivery(f.head.deliveryId).status, "failed");
    assert.equal(f.mailbox.listWakeDeliveries(100).length, 0);
    const next = f.store.enqueueAgentTask({ operationId:"next", agentId:project.agentId, sessionId:project.sessionId,
      kind:"user", priority:0, text:"next", source:{type:"remote-client"} });
    assert.equal(f.store.claimAgentTask(next.operationId).status, "running");
  } finally { await f.close(); }
});

test("channel sender propagates a definite pre-send refusal without retrying the batch", async () => {
  const f = await mailboxFixture();
  try {
    const { createCoordinationDeliveryDomain } = await import("../src/store/coordinationDeliveryDomain.mjs");
    const { createSessionChannelDeliveryOperation } = await import("../src/application/sessionChannelDeliveryOperation.mjs");
    const domain = createCoordinationDeliveryDomain(f.store, { channels:f.service, channelMailbox:f.mailbox });
    f.store.claimAgentTask(f.enqueue().operationId);
    let calls = 0;
    const operation = createSessionChannelDeliveryOperation({
      store: {query:(name,args)=>domain[name](...args), command:(name,args)=>domain[name](...args)},
      sessionChannelService:f.service, now:f.service.clock,
      sendMessage:async () => {
        calls++;
        throw Object.assign(new Error("Rejected before Provider call"), {code:"STALE_WORKSPACE_ROUTE",dispatchState:"not_sent"});
      }
    });
    assert.equal((await operation.dispatchSessionChannelDelivery(f.head.deliveryId)).status, "failed");
    assert.equal((await operation.dispatchSessionChannelDelivery(f.head.deliveryId)).status, "failed");
    assert.equal(f.mailbox.getBatchForDelivery(f.head.deliveryId).status, "failed");
    assert.equal(f.mailbox.listWakeDeliveries(100).length, 0);
    assert.equal(calls, 1);
  } finally { await f.close(); }
});

test("new Channel target normalizes model titles and reuses legacy pending requests", async t => {
  const f = await fixture();
  t.after(async () => { await f.store.close(); await rm(f.directory, {recursive:true,force:true}); });
  const input = {requestingSessionId:"session:a",targetProjectId:"work:channel",sessionAgentId:"agent:b",
    title:"在 U1 用 HA‑ViD 测试",body:"验证现有方案",idempotencyKey:"same-create"};
  const pending = f.service.requestChannel(input);
  assert.equal(pending.request.title,"在_U1_用_HA-ViD_测试");
  f.store.db.run("UPDATE session_collaboration_channel_requests SET request_json=json_set(request_json,'$.title',?) WHERE request_id=?",
    [input.title,pending.requestId]);
  assert.deepEqual(f.service.requestChannel(input),pending);
  assert.equal(f.service.requestChannel({...input,title:"🔥",idempotencyKey:"emoji"}).request.title,input.body);
});

test("a third Session reads Channel history and cannot write as a participant", async t => {
  const f = await childFixture(t);
  f.service.requestChannel(f.input);
  const [channel] = f.service.listChannels("session:b");
  assert.ok(channel);
  assert.deepEqual(f.service.listChannels("session:b",{memberOnly:true}),{channels:[],next:null});
  const own = f.service.listChannels("session:a",{memberOnly:true});
  assert.equal(own.channels[0].channelId,channel.channelId);
  assert.equal(f.service.listChannels("session:a",{memberOnly:true,after:channel.channelId}).channels.length,0);
  const other = f.store.createProject({id:"work:separate",name:"Separate"});
  f.store.createWorkerSession({id:"session:separate",projectId:other.id,title:"Separate",mainAgentId:"agent:b"},{originType:"direct_user"});
  f.store.createSession({id:"session:separate",title:"Separate",provider:"test-provider",agentId:"agent:b",
    sessionKind:"worker",projectId:other.id,logicalSessionId:"session:separate",workerSessionId:"session:separate",cwd:f.directory});
  f.store.createLogicalSessionRoute({logicalSessionId:"session:separate",legacySessionId:"session:separate",
    providerThreadId:"provider:separate",providerSessionId:"provider:separate",providerId:"test-provider",boundCwd:f.directory,sessionName:"Separate"});
  assert.throws(() => f.service.listMessages(channel.channelId,"session:separate"),{code:"CHANNEL_PARTICIPANT_REQUIRED"});
  const messages = f.service.listMessages(channel.channelId,"session:b");
  assert.ok(messages.some(message => message.body === f.input.body));
  assert.throws(() => f.service.sendMessage({channelId:channel.channelId,senderSessionId:"session:b",
    body:"outside",idempotencyKey:"outsider"}), {code:"CHANNEL_PARTICIPANT_REQUIRED"});
});

test("the live target creation card has the committed request identity before its row exists", async t => {
  const f = await fixture();
  t.after(async () => { await f.store.close(); await rm(f.directory,{recursive:true,force:true}); });
  const input = {requestId:"channel_request:live",requestingSessionId:"session:a",targetProjectId:"work:channel",sessionAgentId:"agent:b",
    body:"hello",idempotencyKey:"live"};
  const preview = f.service.previewChannelRequest(input);
  assert.equal(preview.sessionId,"session:a");
  assert.equal(preview.item.collaborationConfirmationId,input.requestId);
  assert.equal(f.service.getRequest(input.requestId),null);
  assert.equal(f.service.requestChannel(input).requestId,input.requestId);
  assert.equal(f.service.previewChannelRequest(input),null);
});

test("existing Sessions skip the confirmation preview even with a stale client flag", async t => {
  const f = await childFixture(t);
  const input = { ...f.input, requiresExplicitConfirmation: true };
  assert.equal(f.service.previewChannelRequest(input), null);
  assert.equal(f.service.requestChannel(input).status, "sent");
  assert.equal(f.service.listPendingRequestRoutes().length, 0);
});
