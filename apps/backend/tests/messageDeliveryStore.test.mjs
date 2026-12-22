import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { pinnedImagePath } from "../src/application/attachmentPin.mjs";
import { publicClientMessage } from "../src/application/publicClientMessage.mjs";
import { messageDomainHandlers } from "../src/store/messageDomainCommands.mjs";

async function fixture({ isolated = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "corptie-message-delivery-"));
  const store = new CorptieStore({ dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json"),
    ...(isolated ? { dataRoot: directory, manageProcessEnvironment: false } : {}) });
  await store.initialize(isolated ? { resolveDataPath: false, initializeRuntimeIndexes: false } : undefined);
  store.createAgent({ id: "agent:one", name: "Agent", role: "independentContributor" });
  store.upsertSession({
    id: "session:one",
    title: "Delivery",
    agent: "Agent",
    agentId: "agent:one",
    provider: "provider:test",
    status: "complete"
  });
  return { directory, store };
}

const binding = {
  bindingId: "binding:one",
  providerId: "provider:test",
  providerSessionId: "thread:one",
  routingVersion: 4
};

test("queue insertion failure rolls back Delivery, Timeline, events, Outbox and notifications", async () => {
  const { directory, store } = await fixture();
  try {
    const revision = store.stateRevision();
    const timelineRevision = store.sessionTimelineRevision("session:one");
    const notifications = [];
    store.setStateDirtyListener(() => notifications.push("state"));
    store.setTimelineDirtyListener(() => notifications.push("timeline"));
    const input = { deliveryId: "delivery:rollback", messageId: "message:rollback",
      sessionId: "session:one", binding, agentId: "agent:one", text: "atomic creation" };
    const original = store.enqueueAgentTaskWithResult;
    const failure = new Error("injected queue insertion failure");
    store.enqueueAgentTaskWithResult = () => { throw failure; };
    try {
      assert.throws(() => store.createUserMessageDelivery(input), error => error === failure);
    } finally {
      store.enqueueAgentTaskWithResult = original;
    }
    assert.equal(store.getMessageDelivery(input.deliveryId), null);
    assert.equal(store.getSessionItem(input.sessionId, input.messageId), null);
    assert.deepEqual(store.listSessionEvents(input.sessionId), []);
    assert.deepEqual(store.listPendingEventOutbox(), []);
    assert.equal(store.stateRevision(), revision);
    assert.equal(store.sessionTimelineRevision(input.sessionId), timelineRevision);
    assert.deepEqual(notifications, []);
    assert.equal(store.createUserMessageDelivery(input).inserted, true);
    const delivery = store.getMessageDelivery(input.deliveryId);
    notifications.length = 0;
    const committedTimelineRevision = store.sessionTimelineRevision(input.sessionId);
    assert.throws(() => store.runInTransaction(() => {
      store.updateMessageDelivery(input.deliveryId, { status: "processing", providerTurnId: "turn:test" });
      assert.deepEqual(notifications, []);
      throw failure;
    }), error => error === failure);
    assert.deepEqual(store.getMessageDelivery(input.deliveryId), delivery);
    assert.equal(store.getSessionItem(input.sessionId, input.messageId).status, "queued");
    assert.equal(store.sessionTimelineRevision(input.sessionId), committedTimelineRevision);
    assert.deepEqual(notifications, []);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("user message, Delivery, queue work, domain event, and Outbox commit together before dispatch", async () => {
  const { directory, store } = await fixture();
  try {
    const timelineNotifications = [];
    store.setTimelineDirtyListener((change) => timelineNotifications.push(change));
    const created = store.createUserMessageDelivery({
      deliveryId: "delivery:one",
      messageId: "message:one",
      sessionId: "session:one",
      binding,
      agentId: "agent:one",
      text: "run once",
      source: { type: "desktop" },
      createdAt: "2026-08-26T10:00:00.000Z"
    });

    assert.equal(created.inserted, true);
    assert.equal(store.listMemoryExtractionJobs()[0].reason, "message_committed");
    assert.equal(created.delivery.status, "queued");
    assert.equal(created.message.text, "run once");
    assert.equal(created.message.status, "queued");
    assert.equal(created.message.bindingId, binding.bindingId);
    assert.equal(created.task.status, "queued");
    assert.equal(created.task.operationId, "message:one");
    assert.equal(Object.hasOwn(created.task, "taskId"), false);
    assert.equal(created.task.source.deliveryId, "delivery:one");
    assert.equal(store.listSessionEvents("session:one")[0].type, "SessionUserMessageCreated");
    assert.equal(store.listPendingEventOutbox()[0].event_type, "MessageDeliveryQueued");
    assert.equal(store.getSession("session:one").deliveryStatus, "queued");
    assert.equal(timelineNotifications.length, 1);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("message creation is idempotent and a conflicting Delivery key is explicit", async () => {
  const { directory, store } = await fixture();
  const input = {
    deliveryId: "delivery:one",
    messageId: "message:one",
    sessionId: "session:one",
    binding,
    agentId: "agent:one",
    text: "run once"
  };
  try {
    assert.equal(store.createUserMessageDelivery(input).inserted, true);
    assert.equal(store.createUserMessageDelivery(input).inserted, false);
    assert.equal(store.getItems("session:one").length, 1);
    assert.equal(store.listSessionEvents("session:one").length, 1);
    assert.equal(store.listPendingEventOutbox().length, 1);
    assert.throws(
      () => store.createUserMessageDelivery({ ...input, messageId: "message:other" }),
      (error) => error.code === "MESSAGE_DELIVERY_CONFLICT"
    );
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a fresh message cannot reuse the operation of an Automation", async () => {
  const { directory, store } = await fixture();
  const operationId = "operation:reserved";
  const sessionId = "session:one";
  const agentId = "agent:one";
  try {
    store.enqueueAgentTask({ operationId, sessionId, agentId, kind: "user", text: "automation", priority: 75,
      source: { type: "scheduled_session_task", automationId: "automation:one" } });
    assert.throws(() => store.createUserMessageDelivery({ sessionId, agentId, messageId: operationId,
      deliveryId: "delivery:reserved", binding, text: "manual" }), { code: "MESSAGE_DELIVERY_CONFLICT" });
    assert.equal(store.getMessageDelivery("delivery:reserved"), null);
    assert.equal(store.getSessionItem(sessionId, operationId), null);
    assert.equal(store.getAgentTask(operationId).source.automationId, "automation:one");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("public checklist projection keeps logical owners and separates assignment execution from completion", () => {
  const plan = { schemaVersion: 1, logicalSessionId: "logical:one", planId: "checklist:stable", revision: 7,
    lifecycle: "active", closed: false, completedCount: 0, executionAvailable: true, updatedAt: "now",
    steps: [{ stepId: "item:one", text: "API", status: "pending", assignment: {
      logicalSessionId: "logical:child", dispatchId: "dispatch:one", status: "stopped", providerBindingId: "private"
    } }] };
  const projected = publicClientMessage({ id: "row:one", type: "executionChecklist", text: "", executionPlan: plan }).executionPlan;
  assert.equal(projected.logicalSessionId, plan.logicalSessionId);
  assert.equal(projected.planId, plan.planId);
  assert.equal(projected.revision, 7);
  assert.equal(projected.closed, false);
  assert.equal(projected.completedCount, 0);
  assert.equal(projected.steps[0].status, "pending");
  const assignment = projected.steps[0].assignment;
  assert.equal(assignment.logicalSessionId, "logical:child");
  assert.equal(assignment.dispatchId, "dispatch:one");
  assert.equal(assignment.status, "stopped");
  assert.equal(assignment.providerBindingId, undefined);
});

test("public message projection retains the exact fixed image without private import metadata", () => {
  const pin = { artifactId: "artifact:png", referenceId: "artifact_reference:png", version: 3, contentHash: "a".repeat(64) };
  const image = { managedPath: "chat-resources/sessions/one/images/one.png", fileName: "one.png",
    mimeType: "image/png", byteLength: 68, ...pin };
  const projected = publicClientMessage({ id: "message:png", type: "userMessage", text: "screenshot",
    images: [{ ...image, originalPath: "/private/import.png", storageKey: "private", providerBindingId: "private" }] });
  assert.deepEqual(projected.images, [image]);
});

test("persisting a fixed PNG reference adds only its retention index and reuses lost-reply identity", async t => {
  async function capture(pin, text = "screenshot") {
    const { directory, store } = await fixture({ isolated: true });
    try {
      const route = store.createLogicalSessionRoute({ logicalSessionId: "logical:one", legacySessionId: "session:one",
        providerId: "provider:test", providerThreadId: "thread:one", providerSessionId: "thread:one", boundCwd: directory });
      const binding = route.activeBinding;
      const seed = { artifactId: "artifact:png", actorId: "agent:one", createdAt: "now" };
      store.createArtifactMetadata({ ...seed, projectId: null, scope: "session", visibility: "session_private",
        boundSessionId: "session:one", title: "PNG" });
      store.createArtifactVersion({ ...seed, version: 3, byteLength: 68, mimeType: "image/png", approvalStatus: "approved" });
      store.createArtifactReference({ ...seed, referenceId: "artifact_reference:png", projectId: null, sessionId: "session:one",
        relation: "handoff", required: false, versionPolicy: "fixed", pinnedVersion: 3, authorizedAt: "now" });
      const root = "chat-resources/sessions/logical_one/images";
      const image = { managedPath: pin.referenceId ? pinnedImagePath(root, pin) : root + "/image.png", ...pin };
      const content = { text, images: [image] };
      const input = { deliveryId: "delivery:png", messageId: "message:png", sessionId: "session:one",
        binding, agentId: "agent:one", text: content.text, content, source: { type: "desktop", messageContent: content } };
      const calls = { reads: 0, writes: 0 };
      const retention = { reads: 0, writes: 0 };
      const measure = store.db.measure;
      store.db.measure = function (sql, source, operation, action) {
        if (operation === "selectOne" || operation === "selectAll") calls.reads++;
        if (operation === "run" && /^\s*(INSERT|UPDATE|REPLACE|DELETE)\b/i.test(sql)) calls.writes++;
        if (operation === "selectOne" && /SELECT i\.text,i\.presentation_text,i\.raw_metadata_json,s\.project_id FROM session_items/.test(sql)) retention.reads++;
        if (operation === "run" && /INSERT OR IGNORE INTO artifact_consumer_pins/.test(sql)) retention.writes++;
        return measure.call(this, sql, source, operation, action);
      };
      try { assert.equal(store.createUserMessageDelivery(input).inserted, true); }
      finally { store.db.measure = measure; }
      const expectedPins = pin.referenceId || text.includes("artifact:") ? 1 : 0;
      assert.deepEqual(retention, { reads: expectedPins, writes: expectedPins });
      assert.equal(store.selectOne(`SELECT count(*) AS n FROM artifact_consumer_pins
        WHERE kind='message' AND source_id=? AND source_part=? AND artifact_id=? AND version=?`,
        [input.sessionId, input.messageId, seed.artifactId, 3]).n, expectedPins);
      const item = () => store.getSessionItem(input.sessionId, input.messageId);
      assert.deepEqual(item().images, [image]);
      const changes = () => store.selectOne("SELECT total_changes() AS n").n;
      const before = changes();
      assert.equal(store.createUserMessageDelivery(input).inserted, false);
      assert.equal(changes(), before);
      if (pin.referenceId) {
        for (const change of [{ referenceId: "artifact_reference:different" }, { artifactId: "artifact:other" }, { contentHash: "0".repeat(64) }, { version: 4 }]) {
          const other = { ...content, images: [{ ...image, ...change }] };
          assert.throws(() => store.createUserMessageDelivery({ ...input, content: other, source: { ...input.source, messageContent: other } }),
            { code: "MESSAGE_DELIVERY_CONFLICT" });
        }
        assert.equal(changes(), before);
        store.upsertTimelineItemProjection(input.sessionId, { ...item(), rawMetadataJSON: '{"provider":"echo"}' });
        assert.deepEqual(item().images, [image]);
        store.upsertTimelineItemProjection(input.sessionId, { ...item(), rawMetadataJSON: '{"images":[]}' });
        assert.deepEqual(item().images, [image]);
        const retry = { ...input, messageId: "message:second", deliveryId: "delivery:second" };
        const stripped = { ...content, images: [{ managedPath: image.managedPath }] };
        assert.throws(() => store.createUserMessageDelivery({ ...retry, content: stripped, source: { ...input.source, messageContent: stripped } }),
          { code: "MESSAGE_IMAGE_UNAVAILABLE" });
        assert.throws(() => store.createUserMessageDelivery({ ...retry, binding: { ...binding, bindingId: "old" } }),
          { code: "MESSAGE_IMAGE_UNAVAILABLE" });
        assert.throws(() => store.createUserMessageDelivery({ ...retry,
          binding: { ...binding, permissionSnapshot: { different: true } } }), { code: "MESSAGE_IMAGE_UNAVAILABLE" });
        // A retry is tied to the admitted intent even when the transport has
        // a different (already deleted) temporary message identity.
        messageDomainHandlers.initializeReliableMessageSchema(store);
        const clientReceipt = { deviceId: "test", requestId: "png", payloadHash: "payload",
          acceptedAt: "2026-01-01", expiresAt: "2027-01-01" };
        const messageId = "client:" + createHash("sha256").update("test:png").digest("hex");
        const source = { ...input.source, clientReceipt };
        const { task, delivery } = store.createUserMessageDelivery({ ...retry, messageId, source });
        store.updateAgentTask(task.operationId, { status: "failed", source: { ...task.source, dispatchBlock: { code: "SESSION_BINDING_CHANGED" } } });
        store.updateMessageDelivery(delivery.deliveryId, { status: "failed", attemptCount: 1 });
        store.db.run("INSERT INTO deleted_user_messages VALUES(?,?,?,?)", [input.sessionId, retry.messageId, "old", "now"]);
        clientReceipt.retryRejectedAt = messageDomainHandlers.readReliableMessageIntent(store, "test", "png", true).receipt.updatedAt;
        const reopen = () => store.runInTransaction(() => messageDomainHandlers.admitUserMessage(store, { ...retry, source }));
        store.db.run("UPDATE artifact_references SET revoked_at=? WHERE reference_id=?", ["now", pin.referenceId]);
        const revoked = changes();
        assert.throws(() => store.createUserMessageDelivery({ ...retry, messageId: "fresh", deliveryId: "fresh" }), { code: "MESSAGE_IMAGE_UNAVAILABLE" });
        assert.throws(reopen, { code: "MESSAGE_IMAGE_UNAVAILABLE" });
        assert.equal(changes(), revoked);
        store.db.run("UPDATE artifact_references SET revoked_at=NULL WHERE reference_id=?", [pin.referenceId]);
        assert.equal(reopen().delivery.messageId, messageId);
      }
      return calls;
    } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
  }
  const baseline = await capture({});
  const markdown = await capture({}, "[screenshot](artifact:png?version=3&hash=" + "b".repeat(64) + ")");
  const pinned = await capture({ artifactId: "artifact:png", referenceId: "artifact_reference:png",
    version: 3, contentHash: "b".repeat(64) });
  t.diagnostic(JSON.stringify({ baseline, pinned, readDelta: pinned.reads - baseline.reads,
    writeDelta: pinned.writes - baseline.writes }));
  assert.ok(baseline.reads > 0 && baseline.writes > 0);
  // Timeline retention reads the committed projection and indexes its
  // immutable version. Admission and grant checks must add no other calls.
  assert.deepEqual(pinned, { reads: baseline.reads + 1, writes: baseline.writes + 1 });
  assert.deepEqual(pinned, markdown);
});

test("message image references persist in Timeline metadata without storing image bytes", async () => {
  const { directory, store } = await fixture();
  try {
    const image = {
      managedPath: "chat-resources/sessions/session_one/images/image.png",
      originalPath: "/Users/example/Desktop/image.png"
    };
    store.createUserMessageDelivery({
      deliveryId: "delivery:image",
      messageId: "message:image",
      sessionId: "session:one",
      binding,
      agentId: "agent:one",
      text: "",
      content: { text: "", images: [image] }
    });

    const item = store.getSessionItem("session:one", "message:image");
    assert.deepEqual(item.images, [image]);
    assert.equal(JSON.stringify(item).includes("data:image"), false);
    store.upsertTimelineItemProjection("session:one", {
      ...item, text: "[localImage]", rawMetadataJSON: JSON.stringify({ provider: "echo", status: "completed" })
    });
    assert.deepEqual(store.getSessionItem("session:one", "message:image").images, [image]);
    const revision = store.sessionTimelineRevision("session:one");
    store.upsertTimelineItemProjection("session:one", {
      ...item, text: "[localImage]", rawMetadataJSON: JSON.stringify({ provider: "echo", status: "completed" })
    });
    assert.equal(store.sessionTimelineRevision("session:one"), revision);
    store.upsertTimelineItemProjection("session:one", {
      ...item, rawMetadataJSON: JSON.stringify({ images: [] })
    });
    assert.deepEqual(store.getSessionItem("session:one", "message:image").images, []);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Delivery state updates increment only the message row Timeline and preserve audit fields", async () => {
  const { directory, store } = await fixture();
  try {
    store.createUserMessageDelivery({
      deliveryId: "delivery:one",
      messageId: "message:one",
      sessionId: "session:one",
      binding,
      agentId: "agent:one",
      text: "run once"
    });
    const initialRevision = store.sessionTimelineRevision("session:one");
    const dispatching = store.updateMessageDelivery("delivery:one", {
      status: "dispatching",
      attemptCount: 1,
      lastAttemptAt: "2026-08-26T10:00:01.000Z"
    });
    assert.equal(dispatching.attemptCount, 1);
    const accepted = store.updateMessageDelivery("delivery:one", {
      status: "accepted",
      providerTurnId: "turn:one",
      providerAcknowledgedAt: "2026-08-26T10:00:01.100Z"
    });
    assert.equal(accepted.providerTurnId, "turn:one");
    assert.equal(store.getSessionItem("session:one", "message:one").status, "accepted");
    assert.equal(store.sessionTimelineRevision("session:one"), initialRevision + 2);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the first Provider Turn event durably claims the single dispatching Delivery", async () => {
  const { directory, store } = await fixture();
  try {
    store.createUserMessageDelivery({
      deliveryId: "delivery:one",
      messageId: "message:one",
      sessionId: "session:one",
      binding,
      agentId: "agent:one",
      text: "run once"
    });
    store.updateMessageDelivery("delivery:one", {
      status: "dispatching",
      attemptCount: 1,
      lastAttemptAt: "2026-08-26T10:00:01.000Z"
    });

    const claimed = store.claimDispatchingMessageDeliveryForProviderTurn(
      "session:one",
      binding.bindingId,
      "provider-turn:one",
      "2026-08-26T10:00:01.010Z"
    );

    assert.equal(claimed.messageId, "message:one");
    assert.equal(claimed.providerTurnId, "provider-turn:one");
    assert.equal(claimed.status, "processing");
    assert.equal(store.getSessionItem("session:one", "message:one").turnId, "provider-turn:one");
    assert.equal(
      store.claimDispatchingMessageDeliveryForProviderTurn(
        "session:one",
        binding.bindingId,
        "provider-turn:one"
      ).deliveryId,
      "delivery:one"
    );
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an unsent Delivery can move atomically to a recovered Provider binding", async () => {
  const { directory, store } = await fixture();
  try {
    store.createUserMessageDelivery({
      deliveryId: "delivery:recover",
      messageId: "message:recover",
      sessionId: "session:one",
      binding,
      agentId: "agent:one",
      text: "recover without duplication"
    });

    const recovered = store.rerouteUnsentMessageDelivery("delivery:recover", {
      bindingId: "binding:recovered",
      providerId: "openclacky",
      providerSessionId: "clacky:recovered",
      routingVersion: 3
    });

    assert.equal(recovered.bindingId, "binding:recovered");
    assert.equal(recovered.providerId, "openclacky");
    assert.equal(recovered.providerSessionId, "clacky:recovered");
    assert.equal(recovered.routingVersion, 3);
    assert.equal(recovered.status, "queued");
    assert.equal(recovered.attemptCount, 0);
    store.updateMessageDelivery("delivery:recover", { status: "dispatching", attemptCount: 1 });
    assert.throws(() => store.rerouteUnsentMessageDelivery("delivery:recover", binding),
      { code: "MESSAGE_DELIVERY_REROUTE_UNSAFE" });
    assert.equal(store.getSessionItem("session:one", "message:recover").text, "recover without duplication");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});


test("terminal Deliveries preserve outcomes and exact Turn correlation on replay", async () => {
  const { directory, store } = await fixture();
  try {
    for (const status of ["completed", "failed", "cancelled"]) {
      const id = `delivery:${status}`;
      store.createUserMessageDelivery({ deliveryId: id, messageId: `message:${status}`,
        sessionId: "session:one", binding, agentId: "agent:one", text: "terminal" });
      store.updateMessageDelivery(id, { status: "processing", providerTurnId: `turn:${status}` });
      // A different binding's Turn must never settle this Delivery.
      store.upsertSessionTurn({sessionId:"session:one",bindingId:"binding:other",routingVersion:4,
        turnId:`turn:${status}`,executionStatus:status});
      assert.equal(store.settleMessageDeliveryFromTurn(id).status, "processing");
      store.upsertSessionTurn({sessionId:"session:one",bindingId:binding.bindingId,routingVersion:4,
        turnId:`turn:${status}`,executionStatus:status,failure:status === "failed" ? {message:"original failure"} : null});
      assert.equal(store.settleMessageDeliveryFromTurn(id).status, status);
      const settled = store.getMessageDelivery(id);
      const revision = store.sessionTimelineRevision("session:one");
      for (const next of ["accepted", "processing", "completed", "failed", "cancelled"]) {
        store.updateMessageDelivery(id, {status:next,lastError:"late error"});
        assert.deepEqual(store.getMessageDelivery(id), settled);
      }
      store.updateMessageDelivery(id, {status:"dispatching",attemptCount:99,lastAttemptAt:"late",
        providerTurnId:"turn:other",lastError:null});
      assert.deepEqual(store.getMessageDelivery(id), settled, "late acknowledgements cannot overwrite correlation or audit");
      store.settleMessageDeliveryFromTurn(id);
      assert.equal(store.sessionTimelineRevision("session:one"), revision);
      assert.equal(store.getSessionItem("session:one", `message:${status}`).status, status);
      assert.equal(settled.lastError, status === "failed" ? "original failure" : null);
    }
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('worker admission commits atomically and rejects a changed binding without partial state', async () => {
  const { directory, store } = await fixture();
  try {
    const route=store.createLogicalSessionRoute({logicalSessionId:'logical:one',legacySessionId:'session:one',
      providerThreadId:'thread:one',providerId:'provider:test',providerSessionId:'thread:one',bindingId:'binding:one',
      boundCwd:directory,title:'Delivery'});
    const actual=store.getLogicalSession('logical:one').activeBinding;
    const input={deliveryId:'delivery:worker',messageId:'message:worker',sessionId:'session:one',
      binding:actual,agentId:'agent:one',text:'atomic worker admission',source:{type:'desktop'}};
    const first=await store.createUserMessageDeliveryAsync(input);
    assert.equal(first.inserted,true);
    assert.equal(store.getAgentTask(input.messageId).status,'queued');
    assert.equal(store.getMessageDelivery(input.deliveryId).status,'queued');
    const second=await store.createUserMessageDeliveryAsync(input);
    assert.equal(second.inserted,false);
    assert.equal(store.listSessionEvents(input.sessionId).filter(e=>e.type==='SessionUserMessageCreated').length,1);
    await assert.rejects(store.createUserMessageDeliveryAsync({...input,messageId:'message:stale',deliveryId:'delivery:stale',
      binding:{...actual,bindingId:'binding:stale'}}),{code:'STALE_WORKSPACE_ROUTE'});
    assert.equal(store.getMessageDelivery('delivery:stale'),null);
  } finally { await store.close(); await rm(directory,{recursive:true,force:true}); }
});

test('concurrent worker claims reserve a Session once',async()=>{
  const {directory,store}=await fixture();
  try {
    for(const id of ['one','two']) store.createUserMessageDelivery({
      deliveryId:'delivery:'+id,messageId:'message:'+id,sessionId:'session:one',binding,agentId:'agent:one',text:id});
    const claims=await Promise.all([store.claimAgentTaskAsync(store.getAgentTask('message:one')),store.claimAgentTaskAsync(store.getAgentTask('message:two'))]);
    assert.equal(claims.filter(Boolean).length,1);
    assert.equal(store.listQueuedAgentTasksForSession('session:one',10).length,1);
  } finally {await store.close();await rm(directory,{recursive:true,force:true});}
});

test('same message identity returns its committed receipt and rejects changed content',async()=>{
  const {directory,store}=await fixture();
  try {
    const input={deliveryId:'delivery:replay',messageId:'message:replay',sessionId:'session:one',binding,
      agentId:'agent:one',text:'once'};
    const first=store.createUserMessageDelivery(input);
    const again=store.createUserMessageDelivery(input);
    assert.equal(first.inserted,true); assert.equal(again.inserted,false);
    assert.equal(again.task.operationId,first.task.operationId);
    assert.throws(()=>store.createUserMessageDelivery({...input,text:'different'}),{code:'MESSAGE_DELIVERY_CONFLICT'});
    assert.equal(store.getAgentTask(input.messageId).text,'once');
  } finally {await store.close();await rm(directory,{recursive:true,force:true});}
});

test('real HTTP lost acknowledgement reconciles once during concurrent Artifact indexing',async t=>{
  const {createServer}=await import('node:http');
  const {once}=await import('node:events');
  const {handleSessionInteractionHttpRequest}=await import('../src/application/sessionInteractionHttpApi.mjs');
  const {createSessionMessageReceiptReader}=await import('../src/application/sessionMessageReceiptReader.mjs');
  const {directory,store}=await fixture();
  const receipts=createSessionMessageReceiptReader({getDatabasePath:()=>store.dbPath});
  let dropped=false;
  const server=createServer((request,response)=>{
    if(request.url==='/health') {response.end('ok');return;}
    handleSessionInteractionHttpRequest({request,response,url:new URL(request.url,'http://localhost'),
      readSessionMessageReceipt:receipts.readSessionMessageReceipt,
      requireSessionReference:id=>({sessionId:id}),userMessageCommandSource:()=>({type:'desktop'}),
      readJson:async req=>{let body='';for await(const chunk of req)body+=chunk;return JSON.parse(body);},
      sendUnifiedSessionMessage:async(sessionId,input)=>{
        const result=store.createUserMessageDelivery({...input,sessionId,binding,agentId:'agent:one'});
        return {accepted:true,inserted:result.inserted};
      },unifiedErrorStatus:error=>error.statusCode ?? 500,
      sendJson:(res,status,body)=>{
        if(request.method==='POST'&&!dropped) {dropped=true;res.destroy();return;}
        res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body));
      }});
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const base=`http://127.0.0.1:${server.address().port}`;
  try {
    for(let i=0;i<100;i++) store.enqueueArtifactSearchDocument({artifactId:`artifact:bulk-${i}`,projectId:'project:test',title:`Item ${i}`,body:'search words '.repeat(4096)});
    const indexing=store.flushArtifactIndex();
    const input={messageId:'message:http',deliveryId:'delivery:http',text:'exactly once'};
    await assert.rejects(fetch(base+'/sessions/session%3Aone/messages',{method:'POST',body:JSON.stringify(input)}));
    const receipt=await fetch(base+'/sessions/session%3Aone/messages/message%3Ahttp/receipt');
    assert.equal((await receipt.json()).accepted,true);
    const replay=await fetch(base+'/sessions/session%3Aone/messages',{method:'POST',body:JSON.stringify(input)});
    assert.equal((await replay.json()).inserted,false);
    const times=[];
    for(let i=0;i<20;i++) {
      const start=performance.now();
      assert.equal(await (await fetch(base+'/health')).text(),'ok');
      const sent=await fetch(base+'/sessions/session%3Aone/messages',{method:'POST',body:JSON.stringify({messageId:`message:bulk-${i}`,deliveryId:`delivery:bulk-${i}`,text:'concurrent'})});
      assert.equal(sent.status,202);
      times.push(performance.now()-start);
    }
    await indexing;
    assert.equal(store.selectOne("SELECT count(*) n FROM agent_operations WHERE operation_id='message:http'").n,1);
    assert.equal(store.selectOne('SELECT count(*) n FROM artifact_index_jobs').n,0);
    t.diagnostic(`100 Artifact documents, HTTP health+admission max=${Math.max(...times).toFixed(2)}ms`);
    assert.ok(Math.max(...times)<2000);
  } finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await receipts.closeMessageReceiptReadPool();await store.close();await rm(directory,{recursive:true,force:true});}
});
