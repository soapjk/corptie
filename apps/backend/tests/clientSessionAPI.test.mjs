import assert from "node:assert/strict";
import test from "node:test";
import { publicClientMessage } from "../src/application/publicClientMessage.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ClientSessionAPI, approvalRequestIsCurrent } from "./helpers/clientSessionTestAPI.mjs";
import { ChatResourceService } from "../src/application/chatResourceService.mjs";
import { createProviderRuntimeRegistryComposition } from "../src/agent-provider/bootstrap/providerRuntimeRegistryComposition.mjs";
import { SessionApplicationService } from "../src/agent-provider/sessionApplicationService.mjs";
import { createCodexSessionCommands } from "../src/adapters/codexSessionCommands.mjs";

const identity = { deviceId: "device:one" };

test("a paired device cannot open a frozen session by its old ID", async () => {
  const session = { id:"session:frozen", deleting:true };
  const api = new ClientSessionAPI({store:{}, readSession: async () => ({session, sessionId:session.id})});
  await assert.rejects(api.session(session.id), {code:"SESSION_NOT_AVAILABLE"});
});

test("a transient schema preparation failure does not poison subsequent receipt requests", async () => {
  let preparations = 0, reads = 0;
  const receipt = { status: "accepted", requestId: "request:retry" };
  const api = new ClientSessionAPI({ store: {}, imageUploads: {}, messageStore: {
    async initializeReliableMessageSchema() {
      if (++preparations === 1) throw Object.assign(new Error("writer unavailable"), { code: "STORE_QUEUE_FULL" });
    },
    async readReliableMessageIntent() { reads++; return { receipt }; }
  } });
  await assert.rejects(api.receipt(identity, "request:retry"), { code: "STORE_QUEUE_FULL" });
  assert.deepEqual(await api.receipt(identity, "request:retry"), receipt);
  assert.equal(preparations, 2);
  assert.equal(reads, 1);
});

test("scheduled messages remain user messages with explicit source and run state metadata", async () => {
  const f = await fixture();
  try {
    const api = new ClientSessionAPI({store: f.store, ...callbacks,
      readWindow: async () => ({revision: 1, items: [
        {id: "m", type: "userMessage", text: "instruction", messageOrigin: "scheduled_task",
          automationRunId: "run", automationName: "Original", userMessageStatus: "queued", operationId: "operation"},
        {id: "automation-run:run", type: "automationEvent", text: "", automationRunId: "run", automationRunStatus: "running"}
      ]})});
    const page = await api.messages(identity, "session:test", new URLSearchParams());
    assert.equal(page.items[0].type, "userMessage");
    assert.equal(page.items[0].messageOrigin, "scheduled_task");
    assert.equal(page.items[0].queuedMessageOperationId, "operation");
    assert.equal(page.items[0].automationRunId, page.items[1].automationRunId);
    assert.equal(page.items[1].automationRunStatus, "running");
  } finally { await f.close(); }
});

test("deletion capability is explicit and session resolution precedes mutation", async () => {
  const f = await fixture();
  try {
    const calls = [];
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      deleteUserMessage: async (...args) => { calls.push(args); return { schemaVersion: 1, status: "deleted", messageId: args[1] }; } });
    assert.equal((await api.capabilities(identity, "session:test")).deleteUnreceivedMessage, true);
    assert.equal((await api.deleteMessage(identity, "session:test", "message:1")).status, "deleted");
    await assert.rejects(api.deleteMessage(identity, "session:missing", "message:1"), { code: "SESSION_NOT_AVAILABLE" });
    assert.deepEqual(calls, [["session:test", "message:1"]]);
    const unsupported = new ClientSessionAPI({ store: f.store, ...callbacks });
    assert.equal((await unsupported.capabilities(identity, "session:test")).deleteUnreceivedMessage, false);
    await assert.rejects(unsupported.deleteMessage(identity, "session:test", "message:1"), { code: "CAPABILITY_UNSUPPORTED" });
  } finally { await f.close(); }
});

test("queue controls revalidate the paired device and reject stale or invalid writes", async () => {
  const f = await fixture();
  try {
    const calls = [];
    const api = new ClientSessionAPI({store:f.store, ...callbacks,
      messageStore:{readMessageQueue:(id, after) => ({id,after})},
      setMessageQueuePaused:(...args) => { calls.push(args); return {paused:true,generation:1}; },
      cancelQueuedMessage:assert.fail});
    const id = "session:test";
    assert.equal((await api.capabilities(identity,id)).messageQueue,true);
    assert.deepEqual(await api.messageQueue(identity,id,"B"),{id,after:"B"});
    await assert.rejects(api.messageQueue(identity,id," "),{code:"INVALID_TASK_ID"});
    const pause = {paused:true,generation:0};
    await assert.rejects(api.setMessageQueuePaused(identity,"missing",pause), {code:"SESSION_NOT_AVAILABLE"});
    await assert.rejects(api.setMessageQueuePaused(identity,id,{paused:1,generation:0}), {code:"INVALID_REQUEST"});
    await assert.rejects(api.setMessageQueuePaused(identity,id,pause,()=>{throw new Error("revoked");}),/revoked/);
    assert.deepEqual(calls,[]);
    assert.equal((await api.setMessageQueuePaused(identity,id,pause)).generation,1);
    await assert.rejects(api.setMessageQueuePaused(identity,id,{paused:false,generation:0}),{code:"MESSAGE_QUEUE_CHANGED"});
    assert.deepEqual(calls,[[id,true,0],[id,false,0]]);
  } finally { await f.close(); }
});

test("queued cancellation is capability gated, scoped, and never interrupts execution", async () => {
  const f = await fixture();
  try {
    const calls = [];
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      cancelQueuedMessage: async (session, task) => {
        calls.push([session, task]);
        if (task === "running") throw Object.assign(new Error("busy"), { code: "SESSION_BUSY" });
      }, stop: () => assert.fail("queue cancellation must not stop a session") });
    assert.equal((await api.capabilities(identity, "session:test")).cancelQueuedMessage, true);
    assert.deepEqual(await api.cancelQueuedMessage(identity, "session:test", { operationId: "queued" }),
      { schemaVersion: 1, status: "cancelled" });
    await assert.rejects(api.cancelQueuedMessage(identity, "session:test", { operationId: "running" }),
      { code: "MESSAGE_NOT_QUEUED" });
    await assert.rejects(api.cancelQueuedMessage(identity, "session:missing", { operationId: "queued" }),
      { code: "SESSION_NOT_AVAILABLE" });
    await assert.rejects(api.cancelQueuedMessage(identity, "session:test", {}), { code: "INVALID_TASK_ID" });
    assert.deepEqual(calls, [["session:test", "queued"], ["session:test", "running"]]);
    const unsupported = new ClientSessionAPI({ store: f.store, ...callbacks });
    assert.equal((await unsupported.capabilities(identity, "session:test")).cancelQueuedMessage, false);
    await assert.rejects(unsupported.cancelQueuedMessage(identity, "session:test", { operationId: "queued" }),
      { code: "CAPABILITY_UNSUPPORTED" });
  } finally { await f.close(); }
});

test("only queued user messages expose their cancellable operation identity", async () => {
  const f = await fixture();
  try {
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      readWindow: async () => ({ revision: 1, items: [
        { id: "1", type: "userMessage", text: "a", userMessageStatus: "queued", operationId: "operation:1" },
        { id: "2", type: "userMessage", text: "b", userMessageStatus: "processing", operationId: "operation:2" },
        { id: "3", type: "agentMessage", text: "c", userMessageStatus: "queued", operationId: "operation:3" }
      ] }) });
    const page = await api.messages(identity, "session:test", new URLSearchParams());
    assert.deepEqual(page.items.map(item => item.queuedMessageOperationId ?? null), ["operation:1", null, null]);
  } finally { await f.close(); }
});

test("device history preserves typed timeline presentation without leaking provider envelopes", async () => {
  const f = await fixture();
  try {
    const presentation = { turnStatus: "running", title: "Read source", presentationRole: "commentary",
      presentationText: "检查代码", sourceType: "tool", localVisibility: "visible",
      processingError: "execution failed", processStartedAt: "2026-09-19T00:00:00Z",
      processEndedAt: "2026-09-19T00:00:01Z",
      executionTurn: { turnId: "turn:1", bindingId: "binding:1", status: "completed",
        startedAt: "2026-09-19T00:00:00Z", endedAt: "2026-09-19T00:00:01Z" } };
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      readWindow: async () => ({ revision: 5, hasEarlier: false, items: [
        { id: "tool:1", turnId: "turn:1", type: "commandExecution", text: "output", ...presentation,
          rawMetadataJSON: "private", rawEventEnvelope: "private", providerCredentials: { token: "private" } },
        { id: "old", type: "agentMessage", text: "old backend" },
        { id: "malformed", type: "agentMessage", text: "invalid metadata", title: { secret: "private" }, turnStatus: 42 },
        { id: "collaboration", type: "userMessage", text: "trusted capsule",
          presentationRole: "collaboration", presentationText: "Please review",
          collaborationDirection: "inbound", collaborationSenderName: "Peer",
          collaborationInitiatorSessionId: "session:source", collaborationInitiatorSessionTitle: "Source",
          collaborationRecipientSessionId: "session:target", collaborationRecipientSessionTitle: "Target",
          collaborationSourceProjectName: "Project A", collaborationTargetProjectName: "Project B",
          collaborationMessageKind: "message",
          collaborationRoutingVersion: 4, rawEventEnvelope: "private" },
      ] }) });
    const { items } = await api.messages(identity, "session:test", new URLSearchParams());
    for (const [key, value] of Object.entries(presentation)) {
      assert.deepEqual(items[0][key], value);
      assert.equal(Object.hasOwn(items[1], key), false);
    }
    assert.equal(items[0].turnId, "turn:1");
    assert.equal(items[2].title, undefined);
    assert.equal(items[2].turnStatus, undefined);
    assert.equal(items[3].presentationRole, "collaboration");
    assert.equal(items[3].collaborationDirection, "inbound");
    assert.equal(items[3].collaborationInitiatorSessionTitle, "Source");
    assert.equal(items[3].collaborationTargetProjectName, "Project B");
    assert.equal(items[3].collaborationRoutingVersion, 4);
    for (const key of ["rawMetadataJSON", "rawEventEnvelope", "providerCredentials"]) {
      assert.equal(Object.hasOwn(items[0], key), false);
    }
  } finally { await f.close(); }
});

test("negotiated coalescing sends one final payload while preserving every revision and legacy clients", async () => {
  const f = await fixture();
  try {
    const api = new ClientSessionAPI({ store: f.store, ...callbacks, readWindow: async () => ({ items: [] }) });
    const item = { id: "one", type: "agentMessage", text: "x".repeat(10000) };
    api.store.sessionTimelineChangesAfter = () => ({ snapshotRequired: false, baseRevision: 1,
      revision: 4, currentRevision: 4, hasMore: false, changes: [
        { revision: 2, itemId: "one", operation: "upsert", item },
        { revision: 3, itemId: "one", operation: "delete", item: null },
        { revision: 4, itemId: "one", operation: "upsert", item }
      ] });
    const legacy = await api.realtimeTimeline(identity, "session:test", 1, { includeDetail: false });
    const compact = await api.realtimeTimeline(identity, "session:test", 1, { includeDetail: false, coalesce: true });
    assert.deepEqual(legacy.changes.map(change => change.operation), ["upsert", "delete", "upsert"]);
    assert.deepEqual(compact.changes.map(change => change.operation), ["noop", "noop", "upsert"]);
    assert.deepEqual(compact.changes.map(change => change.revision), [2, 3, 4]);
    assert.equal(compact.changes.filter(change => change.item).length, 1);
    assert.equal(Object.hasOwn(compact.changes[2].item, "toolExecution"), false);
    assert.ok(JSON.stringify(compact).length < JSON.stringify(legacy).length * 0.6);
    api.store.sessionTimelineChangesAfter = () => ({ snapshotRequired: false, baseRevision: 1,
      revision: 3, currentRevision: 3, hasMore: false, changes: [
        { revision: 2, itemId: "one", operation: "upsert", item },
        { revision: 3, itemId: "one", operation: "delete", item: null }
      ] });
    const deleted = await api.realtimeTimeline(identity, "session:test", 1, { coalesce: true });
    assert.deepEqual(deleted.changes.map(change => change.operation), ["noop", "delete"]);
  } finally { await f.close(); }
});

test("history pages honor byte budgets and retain complete oversized single items", async () => {
  const f = await fixture();
  try {
    const source = Array.from({ length: 40 }, (_, index) => ({ id: String(index), type: "agentMessage", text: "x".repeat(10000) }));
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      readWindow: async () => ({ revision: 5, hasEarlier: false, items: source, authoritativeItemIds: source.map(item => item.id) }) });
    const page = await api.messages(identity, "session:test", new URLSearchParams());
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 128 * 1024);
    assert.equal(page.items.at(-1).id, "39");
    assert.equal(page.hasEarlier, true);
    assert.equal(page.nextBefore, page.items[0].id);
    source.splice(0, source.length, { id: "large", type: "agentMessage", text: "x".repeat(200000) });
    const large = await api.messages(identity, "session:test", new URLSearchParams());
    assert.equal(large.items[0].text.length, 200000);
    assert.equal(large.hasEarlier, false);
  } finally { await f.close(); }
});

test("background snapshots and usage-only deltas carry durable usage without Provider reads", async () => {
  const f = await fixture();
  try {
    const windowRequests = [];
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      readWindow: async (_sessionId, options) => {
        windowRequests.push(options);
        return { revision: 3, hasEarlier: false, items: [] };
      } });
    let usageReads = 0, composerReads = 0;
    api.usageReader = async () => { usageReads += 1; return {}; };
    f.store.upsertSessionUsageSnapshot({ sessionId: "session:test", providerId: "codex-app-server",
      context: { usedTokens: 10, contextWindow: 100, remainingTokens: 90 },
      account: { available: true, provider: "test", rateLimits: { primary: { usedPercent: 20 } } } });
    api.configuration = async () => { composerReads += 1; return { schemaVersion: 1 }; };

    const background = await api.realtimeTimeline(identity, "session:test", 0, { includeDetail: false });
    assert.equal(background.usage.context.usedTokens, 10);
    assert.equal(background.usage.account.rateLimits.primary.usedPercent, 20);
    assert.equal(background.composer, null);
    assert.equal(usageReads, 0);
    assert.equal(composerReads, 0);
    assert.equal(windowRequests[0].before, 48,
      "resident push warms the same bounded source window used by desktop presentation");

    api.store.sessionTimelineChangesAfter = () => ({ snapshotRequired: false, baseRevision: 3,
      revision: 3, currentRevision: 3, hasMore: false, changes: [] });
    f.store.upsertSessionUsageSnapshot({ sessionId: "session:test", providerId: "codex-app-server",
      context: { usedTokens: 30, contextWindow: 100, remainingTokens: 70 } });
    const delta = await api.realtimeTimeline(identity, "session:test", 3, { includeDetail: false });
    assert.equal(delta.kind, "delta");
    assert.equal(delta.usage.context.usedTokens, 30);
    assert.equal(usageReads, 0);

    await api.realtimeTimeline(identity, "session:test", 0, { includeDetail: true });
    assert.equal(usageReads, 1);
    assert.equal(composerReads, 1);
  } finally { await f.close(); }
});

test("device message history preserves three inline chart fences and the managed image on one item", async () => {
  const f = await fixture();
  try {
    const fence = (spec) => `\`\`\`corptie-chart\n${JSON.stringify(spec)}\n\`\`\``;
    const text = [
      "前文", fence({ version: 1, type: "bar", title: "比较", data: [{ label: "甲", value: 2 }] }),
      "中段", fence({ version: 1, type: "line", title: "趋势", data: [{ x: 1, value: 2 }] }),
      "继续", fence({ version: 1, type: "pie", title: "占比", data: [{ label: "甲", value: 2 }] }),
      "后文"
    ].join("\n\n");
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      readWindow: async () => ({ revision: 1, hasEarlier: false, items: [
        { id: "agent:charts", type: "agentMessage", text, images: [
          { managedPath: "managed:chart-image", fileName: "image.png", mimeType: "image/png",
            originalPath: "/private/provider/path" }
        ], rawEventEnvelope: { token: "private" } }
      ] }) });
    const page = await api.messages(identity, "session:test", new URLSearchParams());
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0].text, text);
    assert.equal((page.items[0].text.match(/```corptie-chart/g) ?? []).length, 3);
    assert.deepEqual(page.items[0].images, [{ managedPath: "managed:chart-image",
      fileName: "image.png", mimeType: "image/png", byteLength: null }]);
    assert.equal(Object.hasOwn(page.items[0], "rawEventEnvelope"), false);
  } finally { await f.close(); }
});

test("device receives the complete structured plan without private Provider metadata", async () => {
  const f = await fixture();
  try {
    const plan = { schemaVersion: 1, planId: "plan:one", revision: 2, lifecycle: "active",
      explanation: null, updatedAt: "2026-09-24T00:00:00Z",
      steps: [{ stepId: "step:1", ordinal: 0, text: "Inspect", status: "completed" }] };
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      readWindow: async () => ({ revision: 2, hasEarlier: false, items: [
        { id: "plan:one", turnId: "turn:one", type: "executionPlan", text: "Plan 1/1",
          executionPlan: { ...plan, secret: "private", steps: [{ ...plan.steps[0], secret: "private" }] },
          rawMetadataJSON: "private" }
      ] }) });
    const page = await api.messages(identity, "session:test", new URLSearchParams());
    assert.deepEqual(page.items[0].executionPlan, plan);
    assert.equal(Object.hasOwn(page.items[0], "rawMetadataJSON"), false);
  } finally { await f.close(); }
});

test("approval projection preserves all declared labels without forwarding private fields", () => {
  const options = Array.from({ length: 13 }, (_, i) => ({ id: String(i), role: "deny",
    label: "No, " + "a long command ".repeat(24) + i, privateValue: "sensitive" }));
  const result = publicClientMessage({ type: "choice", id: "id", status: "pending", options });
  assert.deepEqual(result.options, options.map(({ id, role, label }) => ({ id, role, label, selected: false })));
});

test("device approval uses a current item and one declared option, without exposing private fields", async () => {
  const f = await fixture();
  try {
    const calls = [];
    const item = { id: "choice:one", type: "choice", text: "Allow action?", status: "pending",
      options: [{ id: "allow", label: "Allow Once", role: "approve", secret: "hidden" },
        { id: "deny", label: "Deny", role: "deny" }] };
    f.store.upsertTimelineItemProjection("session:test", item);
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      respondToApproval: async (...args) => {
        const pendingDispatch = f.store.getSessionItem(args[0], args[1].itemId);
        assert.equal(approvalRequestIsCurrent(pendingDispatch, null, args[1], args[2]), true);
        calls.push(args);
      },
      readWindow: async () => ({ revision: 1, hasEarlier: false, items: [item] }) });
    const page = await api.messages(identity, "session:test", new URLSearchParams());
    assert.deepEqual(page.items[0].options, [
      { id: "allow", label: "Allow Once", role: "approve", selected: false },
      { id: "deny", label: "Deny", role: "deny", selected: false }
    ]);
    await assert.rejects(api.approval(identity, "session:test", { itemId: item.id, optionId: "other" }),
      { code: "INVALID_APPROVAL_OPTION" });
    const result = await api.approval(identity, "session:test", { itemId: item.id, optionId: "allow" });
    assert.equal(result.status, "submitted");
    assert.equal(f.store.getSessionItem("session:test", item.id).status, "submitted");
    assert.deepEqual(calls[0][1], { itemId: item.id, choiceId: item.id, optionId: "allow", approved: true });
    const afterRestart = new ClientSessionAPI({ store: f.store, ...callbacks,
      respondToApproval: async (...args) => calls.push(args) });
    assert.equal((await afterRestart.approval(identity, "session:test", { itemId: item.id, optionId: "allow" })).status, "submitted");
    assert.equal(calls.length, 1);
    await assert.rejects(afterRestart.approval(identity, "session:test", { itemId: item.id, optionId: "deny" }),
      { code: "APPROVAL_NOT_PENDING" });
    f.store.upsertTimelineItemProjection("session:test", { ...item, status: "selected" });
    await assert.rejects(api.approval(identity, "session:test", { itemId: item.id, optionId: "deny" }),
      { code: "APPROVAL_NOT_PENDING" });
  } finally { await f.close(); }
});

test("unified approval guard allows only the exact mobile dispatching option", () => {
  const item = { id: "approval:one", type: "approval", status: "dispatching", bindingId: "binding:new",
    rawMetadataJSON: JSON.stringify({ approvalSubmission: { optionId: "allow" } }) };
  const source = { type: "remote-client", deviceId: "device:one" };
  assert.equal(approvalRequestIsCurrent(item, "binding:new", { optionId: "allow" }, source), true);
  assert.equal(approvalRequestIsCurrent(item, "binding:new", { optionId: "deny" }, source), false);
  assert.equal(approvalRequestIsCurrent(item, "binding:old", { optionId: "allow" }, source), false);
  assert.equal(approvalRequestIsCurrent(item, "binding:new", { optionId: "allow" }, { type: "desktop" }), false);
  assert.equal(approvalRequestIsCurrent({ ...item, status: "submitted" }, "binding:new", { optionId: "allow" }, source), false);
  assert.equal(approvalRequestIsCurrent({ ...item, status: "pending" }, "binding:new", { optionId: "allow" }, { type: "desktop" }), true);
});

test("device resolves only a pending collaboration confirmation owned by the Session", async () => {
  const f = await fixture();
  try {
    const metadata = {
      collaborationConfirmationId: "confirmation:one",
      collaborationConfirmationStatus: "pending",
      collaborationAuthorizationKind: "session_channel"
    };
    const item = { id: "collaboration-confirmation:one", type: "collaborationConfirmation",
      text: "", status: "pending", presentationRole: "collaboration_confirmation",
      rawMetadataJSON: JSON.stringify(metadata) };
    f.store.upsertTimelineItemProjection("session:test", item);
    const calls = [];
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      respondToSessionChannelRequest: async (...args) => {
        calls.push(args);
        return { status: args[1] ? "confirmed" : "rejected" };
      } });
    assert.equal((await api.capabilities(identity, "session:test")).collaborationConfirmation.available, true);
    const response = await api.collaborationConfirmation(identity, "session:test",
      { itemId: item.id, decision: "confirm" });
    assert.equal(response.status, "confirmed");
    assert.deepEqual(calls[0].slice(0, 2), ["confirmation:one", true]);
    assert.equal(calls[0][2].type, "remote-client");
    await assert.rejects(api.collaborationConfirmation(identity, "session:test",
      { itemId: "missing", decision: "confirm" }), { code: "COLLABORATION_CONFIRMATION_NOT_PENDING" });
  } finally { await f.close(); }
});

test("uncertain approval outcome remains non-replayable after service recreation", async () => {
  const f = await fixture();
  try {
    const item = { id: "approval:unknown", type: "approval", text: "Proceed?", status: "pending",
      options: [{ id: "yes", label: "Yes", role: "approve" }] };
    f.store.upsertTimelineItemProjection("session:test", item);
    let calls = 0;
    const callback = async () => { calls++; throw new Error("transport outcome unknown"); };
    const api = new ClientSessionAPI({ store: f.store, ...callbacks, respondToApproval: callback });
    await assert.rejects(api.approval(identity, "session:test", { itemId: item.id, optionId: "yes" }));
    assert.equal(f.store.getSessionItem("session:test", item.id).status, "awaiting_confirmation");
    const restarted = new ClientSessionAPI({ store: f.store, ...callbacks, respondToApproval: callback });
    await assert.rejects(restarted.approval(identity, "session:test", { itemId: item.id, optionId: "yes" }),
      { code: "APPROVAL_OUTCOME_UNCERTAIN" });
    assert.equal(calls, 1);
  } finally { await f.close(); }
});

test("device multi-question input submits once and retains the complete answer on its card", async () => {
  const f = await fixture();
  try {
    const item = { id: "input:one", turnId: "turn:one", type: "userInput",
      title: "Input required", text: "Choose route", status: "pending",
      rawMetadataJSON: JSON.stringify({ userInput: {
        schemaVersion: 1, isBlocking: true, questions: [
          { id: "route", header: "Route", question: "Choose route", isOther: false,
            isSecret: true, options: [{ label: "A", description: "Fast" }] },
          { id: "token", header: "Token", question: "Enter token", isOther: false,
            isSecret: true, options: null }
        ]
      } }) };
    f.store.upsertTimelineItemProjection("session:test", item);
    const calls = [];
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      respondToUserInput: async (...args) => {
        assert.equal(f.store.getSessionItem(args[0], args[1].itemId).status, "dispatching");
        calls.push(args);
      },
      readWindow: async () => ({ revision: 1, hasEarlier: false, items: [f.store.getSessionItem("session:test", item.id)] }) });
    const page = await api.messages(identity, "session:test", new URLSearchParams());
    assert.equal(page.items[0].userInput.questions[1].isSecret, true);
    assert.equal(Object.hasOwn(page.items[0].userInput, "requestId"), false);
    assert.equal(Object.hasOwn(page.items[0], "rawMetadataJSON"), false);
    const answers = { route: ["A"], token: ["secret-value"] };
    await assert.rejects(api.userInput(identity, "session:test", {
      itemId: item.id, answers: { route: ["other"], token: ["secret-value"] }
    }), { code: "INVALID_USER_INPUT_ANSWER" });
    assert.equal(calls.length, 0);
    const result = await api.userInput(identity, "session:test", { itemId: item.id, answers }, () => {
      f.store.upsertTimelineItemProjection("session:test", { ...item, turnStatus: "completed" });
      return identity;
    });
    assert.equal(f.store.getSessionItem("session:test", item.id).turnStatus, "completed");
    assert.equal(result.status, "submitted");
    assert.deepEqual(calls[0][1], { itemId: item.id, answers });
    assert.deepEqual(f.store.getSessionItem("session:test", item.id).userInput.submittedAnswers, answers);
    assert.deepEqual(f.store.getSessionItem("session:test", item.id).userInput.selectedOptions, { route: ["A"] });
    const completedPage = await api.messages(identity, "session:test", new URLSearchParams());
    assert.deepEqual(completedPage.items[0].userInput.selectedOptions, { route: ["A"] });
    assert.deepEqual(completedPage.items[0].userInput.submittedAnswers, answers);
    assert.equal(JSON.stringify(result).includes("secret-value"), false);
    const restarted = new ClientSessionAPI({ store: f.store, ...callbacks,
      respondToUserInput: async () => assert.fail("submitted input must not replay") });
    assert.equal((await restarted.userInput(identity, "session:test", { itemId: item.id, answers })).status, "submitted");
  } finally { await f.close(); }
});

test("uncertain user-input transport result is never silently replayed", async () => {
  const f = await fixture();
  try {
    const item = { id: "input:unknown", type: "userInput", text: "Answer", status: "pending",
      rawMetadataJSON: JSON.stringify({ userInput: { schemaVersion: 1,
        questions: [{ id: "answer", question: "Answer", options: null }] } }) };
    f.store.upsertTimelineItemProjection("session:test", item);
    let calls = 0;
    const callback = async () => { calls++; throw new Error("transport outcome unknown"); };
    const input = { itemId: item.id, answers: { answer: ["secret-value"] } };
    const api = new ClientSessionAPI({ store: f.store, ...callbacks, respondToUserInput: callback });
    await assert.rejects(api.userInput(identity, "session:test", input));
    assert.equal(f.store.getSessionItem("session:test", item.id).status, "awaiting_confirmation");
    const restarted = new ClientSessionAPI({ store: f.store, ...callbacks, respondToUserInput: callback });
    await assert.rejects(restarted.userInput(identity, "session:test", input),
      { code: "USER_INPUT_OUTCOME_UNCERTAIN" });
    assert.equal(calls, 1);
    assert.equal(JSON.stringify(f.store.getSessionItem("session:test", item.id)).includes("secret-value"), false);
  } finally { await f.close(); }
});

test("device receives only bounded common tool fields, not Provider metadata", async () => {
  const f = await fixture();
  try {
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      readWindow: async () => ({ revision: 3, hasEarlier: false, items: [
        { id: "tool:one", type: "commandExecution", text: "$ pwd\n/tmp", toolExecution: {
          schemaVersion: 1, toolId: "tool:one", name: "Bash", status: "completed",
          input: "pwd", result: "/tmp", privateToken: "secret"
        }, rawMetadataJSON: "private" },
        { id: "tool:two", type: "mcpToolCall", text: "legacy", toolExecution: {
          schemaVersion: 1, toolId: "tool:two", name: "MCP", status: "running",
          input: { apiKey: "must-not-leak", query: "safe" }, result: null
        } }
      ] }) });
    const page = await api.messages(identity, "session:test", new URLSearchParams());
    assert.deepEqual(page.items[0].toolExecution, {
      schemaVersion: 1, toolId: "tool:one", name: "Bash", status: "completed",
      input: "pwd", result: "/tmp"
    });
    assert.equal(Object.hasOwn(page.items[0], "rawMetadataJSON"), false);
    assert.match(page.items[1].toolExecution.input, /\[REDACTED\]/);
    assert.doesNotMatch(page.items[1].toolExecution.input, /must-not-leak/);
  } finally { await f.close(); }
});

test("device receives the same bounded file-change summary without Review or Undo actions", async () => {
  const f = await fixture();
  try {
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      readWindow: async () => ({ revision: 4, hasEarlier: false, items: [
        { id: "change:one", type: "fileChange", text: "edited", changeSet: {
          schemaVersion: 1, truncated: false, changes: [
            { path: "App.swift", kind: "modify", diffPreview: "+hello", diffTruncated: false,
              privateToken: "secret" }
          ], privateToken: "secret"
        }, rawMetadataJSON: "private" }
      ] }) });
    const page = await api.messages(identity, "session:test", new URLSearchParams());
    assert.deepEqual(page.items[0].changeSet, { schemaVersion: 1, truncated: false,
      changes: [{ path: "App.swift", kind: "modify", diffPreview: "+hello", diffTruncated: false }] });
    assert.equal(Object.hasOwn(page.items[0], "fileChanges"), false);
    assert.equal(Object.hasOwn(page.items[0], "rawMetadataJSON"), false);
  } finally { await f.close(); }
});

test("conversation commands persist public results and deduplicate across restart", async () => {
  const f = await fixture();
  try {
    let calls = 0;
    const commands = { list: async () => [], validate: async () => {}, execute: async (id, command, source) => {
      calls++;
      assert.equal(id, "session:test"); assert.equal(command.name, "goal");
      assert.equal(source.type, "remote-client"); assert.equal(source.deviceId, identity.deviceId);
      return { text: "Goal 已设置", messageId: "command:goal-result", privateCredential: "must-not-leak" };
    } };
    const api = new ClientSessionAPI({ store: f.store, ...callbacks, conversationCommands: commands });
    const input = { requestId: "goal_request_1", name: "goal", arguments: "build the app" };
    const result = await api.conversationCommand(identity, "session:test", input);
    assert.equal(result.status, "completed");
    assert.equal(result.kind, "conversation_command");
    assert.deepEqual(result.commandResult, { text: "Goal 已设置", truncated: false, messageId: "command:goal-result" });
    const restored = new ClientSessionAPI({ store: f.store, ...callbacks, conversationCommands: commands });
    assert.deepEqual(await restored.conversationCommand(identity, "session:test", input), result);
    assert.equal(calls, 1);
    await assert.rejects(restored.conversationCommand(identity, "session:test", { ...input, arguments: "other" }), { code: "IDEMPOTENCY_CONFLICT" });
  } finally { await f.close(); }
});

test("concurrent command validation claims one durable dispatch and uncertain outcome is not replayed", async () => {
  const f = await fixture();
  try {
    let calls = 0;
    let finish;
    const dispatch = new Promise(resolve => { finish = resolve; });
    const commands = { list: async () => [], validate: async () => { await Promise.resolve(); },
      execute: async () => { calls++; await dispatch; throw new Error("lost response after side effect"); } };
    const api = new ClientSessionAPI({ store: f.store, ...callbacks, conversationCommands: commands });
    const input = { requestId: "goal_request_2", name: "goal", arguments: "pause" };
    const first = api.conversationCommand(identity, "session:test", input);
    const second = await api.conversationCommand(identity, "session:test", input);
    assert.equal(second.status, "dispatching");
    finish();
    assert.equal((await first).status, "unknown");
    assert.equal((await api.conversationCommand(identity, "session:test", input)).status, "unknown");
    assert.equal(calls, 1);
  } finally { await f.close(); }
});

test("clear requires confirmation and identity changes during validation prevent dispatch", async () => {
  const f = await fixture();
  try {
    let calls = 0;
    const commands = { list: async () => [], validate: async () => {}, execute: async () => { calls++; return { text: "cleared", conversationCleared: true }; } };
    const api = new ClientSessionAPI({ store: f.store, ...callbacks, conversationCommands: commands });
    const input = { requestId: "clear_request_1", name: "clear", arguments: "" };
    await assert.rejects(api.conversationCommand(identity, "session:test", input), { code: "COMMAND_CONFIRMATION_REQUIRED" });
    await assert.rejects(api.conversationCommand(identity, "session:test", { ...input, confirmed: true },
      () => ({ deviceId: "device:other" })), { code: "INVALID_CREDENTIAL" });
    assert.equal(calls, 0);
    const result = await api.conversationCommand(identity, "session:test", { ...input, confirmed: true });
    assert.equal(result.status, "completed");
    assert.equal(result.commandResult.conversationCleared, true);
    assert.equal(calls, 1);
  } finally { await f.close(); }
});

test("command queries, unsupported capabilities and invalid arguments are explicit", async () => {
  const f = await fixture();
  try {
    let calls = 0;
    const commands = { list: async () => [{ name: "goal", available: true, reason: null, requiredPermissions: ["messages.read"] }],
      validate: async (_id, command) => { if (command.name === "ps") throw Object.assign(new Error(), { code: "CAPABILITY_UNSUPPORTED" }); },
      execute: async () => { calls++; return { text: "no active goal" }; } };
    const api = new ClientSessionAPI({ store: f.store, ...callbacks, conversationCommands: commands });
    const catalog = await api.commandCatalog(identity, "session:test");
    assert.equal(catalog.commands[0].canMutate, true);
    assert.equal((await api.conversationCommand(identity, "session:test", { requestId: "query_request_1", name: "goal", arguments: "" })).status, "completed");
    await assert.rejects(api.conversationCommand(identity, "session:test", { requestId: "query_request_2", name: "status", arguments: "unexpected" }), { code: "INVALID_COMMAND_ARGUMENTS" });
    await assert.rejects(api.conversationCommand(identity, "session:test", { requestId: "query_request_3", name: "ps", arguments: "" }), { code: "CAPABILITY_UNSUPPORTED" });
    await assert.rejects(api.conversationCommand(identity, "session:test", { requestId: "query_request_4", name: "unknown", arguments: "" }), { code: "PROVIDER_COMMAND_UNSUPPORTED" });
    assert.equal(calls, 1);
  } finally { await f.close(); }
});
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-client-command-"));
  const store = new CorptieStore({ dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json") });
  await store.initialize();
  store.createSession({ id: "session:test", title: "Test", sessionKind: "assistantChat", status: "complete" });
  return { store, directory, close: async () => { await store.close(); await rm(directory, { recursive: true, force: true }); } };
}
const callbacks = { actions: () => ({ send: { available: true }, interrupt: { available: true } }),
  readWindow: async () => ({ revision: 4, hasEarlier: false, items: [{ id: "item:1", type: "agentMessage", text: "hello", secret: "private", userMessageStatus: "processing", queuePosition: 2 }] }),
  send: async () => {}, stop: async () => {} };

test("image-only messages and mentions use shared send and deduplicate attachments", async () => {
  const f = await fixture();
  try {
    const imports = [], sends = [];
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      images: { available: () => true, import: async (id, image) => {
        imports.push([id, image]); return { managedPath: "chat-resources/session/image.png", originalPath: null };
      } }, send: async (...args) => sends.push(args) });
    const input = { requestId: "image_request", text: "", images: [{ fileName: "image.png", dataBase64: "aGVsbG8=" }] };
    assert.equal((await api.command(identity, "session:test", "send", input)).status, "accepted");
    await api.command(identity, "session:test", "send", input);
    assert.equal(imports.length, 1);
    assert.equal(sends.length, 1);
    assert.equal(sends[0][1].images[0].originalPath, null);
    assert.equal(sends[0][2].type, "remote-client");
    await assert.rejects(api.command(identity, "session:test", "send", {
      ...input, images: [{ ...input.images[0], dataBase64: "d29ybGQ=" }]
    }), { code: "IDEMPOTENCY_CONFLICT" });
    for (const images of [[{ sourcePath: "/etc/passwd" }], [{ fileName: "x", dataBase64: "invalid!" }], Array(9).fill(input.images[0])]) {
      await assert.rejects(api.command(identity, "session:test", "send", { ...input, images }), { code: "INVALID_IMAGES" });
    }
    const noImages = new ClientSessionAPI({ store: f.store, ...callbacks });
    await assert.rejects(noImages.command(identity, "session:test", "send", input), { code: "CAPABILITY_UNSUPPORTED" });
    const mention = { targetType: "project", targetId: "work:test", displayName: "Project" };
    await api.command(identity, "session:test", "send", { requestId: "mention_request", text: "@Project hello", mentions: [mention] });
    assert.deepEqual(sends[1][1].mentions, [mention]);
    await assert.rejects(api.command(identity, "session:test", "send", {
      requestId: "invalid_mention", text: "hello", mentions: [{ ...mention, targetType: "agent" }]
    }), { code: "INVALID_MENTIONS" });
  } finally { await f.close(); }
});

test("scheduled messages are scoped and deduplicated without immediate model sends", async () => {
  const f = await fixture();
  try {
    const scheduled = [];
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      send: async () => assert.fail("scheduled message must not send now"),
      schedule: async (...args) => scheduled.push(args) });
    const schedule = { runAt: new Date(Date.now() + 60000).toISOString(), expiresAt: new Date(Date.now() + 3600000).toISOString() };
    const input = { requestId: "schedule_request", text: "later", schedule };
    assert.equal((await api.command(identity, "session:test", "send", input)).status, "accepted");
    await api.command(identity, "session:test", "send", input);
    assert.deepEqual(scheduled, [["session:test", "later", schedule, identity]]);
    const indefinite = { runAt: schedule.runAt, intervalSeconds: 3600 };
    const repeated = { ...input, requestId: "schedule_recurring", schedule: indefinite };
    await api.command(identity, "session:test", "send", repeated);
    await api.command(identity, "session:test", "send", repeated);
    assert.deepEqual(scheduled[1], ["session:test", "later", indefinite, identity]);
    for (const bad of [{ ...schedule, process: { pid: 1 } }, { ...schedule, intervalSeconds: 0 }, { ...schedule, runAt: "invalid" },
      { ...schedule, expiresAt: schedule.runAt }, { ...schedule, expiresAt: "invalid" }]) {
      await assert.rejects(api.command(identity, "session:test", "send", { ...input, schedule: bad }), { code: "INVALID_SCHEDULE" });
    }
    assert.equal(scheduled.length, 2);
  } finally { await f.close(); }
});

test("a workspace Session advertises only its target's public controls and binds every edit to the current route", async () => {
  const host = { ...identity, sshWorkspace: true, serverId: "target" };
  const owner = "logical:one", sessionId = "session:one";
  const allowed = { available: true };
  const session = { sessionKind: "worker", sessionPurpose: "ordinary", agentId: "role:one", workerSessionId: owner,
    superAgentEnabled: false, superAgentRevision: 4, external: { provider: "first", currentModel: "base",
      sandbox: "read-only", approvalPolicy: "on-request", cwd: "do-not-expose" } };
  const calls = [], reads = [];
  const actions = { send: allowed, switchModel: allowed, switchServiceTier: allowed,
    switchReasoning: allowed, switchProvider: allowed };
  const composer = {
    writable: true, providers: () => ["first", "second"].map(id => ({ id, name: id.toUpperCase(),
      capabilities: ["usage.account.read", "usage.session.read"], available: true, supportsModels: true,
      credentials: "do-not-expose" })),
    read: async () => ({ providerId: "first", currentModel: "base", models: [] }),
    models: async id => ({ models: [{ id, name: "Second", secret: "do-not-expose" }] }),
    update: async (...args) => calls.push(args),
    switchProvider: async (...args) => { calls.push(args); return { status: "waitingForTurn", transition: "do-not-expose" }; },
    updatePermissions: async (...args) => { calls.push(args); return { external: args[1] }; }
  };
  const api = new ClientSessionAPI({ store: {}, messageStore: { initializeReliableMessageSchema() {} }, imageUploads: {},
    readSession: async (_id, options) => {
      reads.push(options);
      return { sessionId, session, roleName: "Engineer",
        logical: { logicalSessionId: owner, routingVersion: 7 } };
    }, actions: () => actions, composer,
    usage: async (_id, _options, current) => {
      assert.equal(current, session);
      return { route: { providerId: "first", model: "base" }, context: { usedTokens: 7 } };
    } });
  const capabilities = await api.capabilities(host, owner, { workspace: true });
  assert.equal(capabilities.workspace.roleName, "Engineer");
  assert.equal(capabilities.workspace.superAgentEnabled, false);
  assert.equal(capabilities.workspace.workerSessionId, owner);
  assert.equal(capabilities.routingVersion, 7);
  assert.equal(capabilities.sandbox, "read-only");
  assert.equal(Object.hasOwn(capabilities, "updatePermissions"), false);
  for (const field of ["routingVersion", "sandbox", "approvalPolicy", "updatePermissions"]) {
    assert.equal(Object.hasOwn(capabilities.workspace, field), false);
  }
  assert.deepEqual(capabilities.workspace.providers.map(p => p.name), ["FIRST", "SECOND"]);
  assert.ok(capabilities.workspace.providers[0].capabilities.includes("usage.session.read"));
  assert.equal(JSON.stringify(capabilities).includes("do-not-expose"), false);
  assert.equal((await api.capabilities(identity, owner, { workspace: true })).workspace, undefined);
  assert.equal((await api.capabilities(host, owner)).workspace, undefined);
  assert.deepEqual(reads, [{ includeRoleName: true }, undefined, undefined]);
  assert.equal((await api.usage(host, owner)).context.usedTokens, 7);
  const edit = (input, authenticate = () => host) => api.configuration(host, owner, { expectedRoutingVersion: 7, ...input }, authenticate);
  const alt = await api.configuration(host, owner, null, () => host, "second");
  assert.equal(alt.providerId, "second");
  assert.equal(alt.models[0].id, "second");
  assert.equal(JSON.stringify(alt).includes("do-not-expose"), false);
  const permissions = { sandbox: "workspace-write", approvalPolicy: "on-request" };
  const condition = { expectedLogicalSessionId: owner, expectedRoutingVersion: 7 };
  await assert.rejects(edit({ model: "test", expectedRoutingVersion: 6 }), { code: "STALE_SESSION_ROUTE" });
  await assert.rejects(edit({ switchProvider: { providerId: "second", confirmed: false } }), { code: "CONFIRMATION_REQUIRED" });
  await assert.rejects(edit({ permissions }, () => ({ ...host, deviceId: "different" })), { code: "DEVICE_AUTH_CHANGED" });
  await assert.rejects(edit({ permissions: { ...permissions, sandbox: "invalid" } }), { code: "INVALID_CONFIGURATION" });
  await assert.rejects(api.configuration(identity, owner, { expectedRoutingVersion: 7, permissions }, () => identity),
    { code: "CAPABILITY_UNSUPPORTED" });
  actions.updatePermissions = { available: false, reason: "SESSION_BUSY" };
  assert.deepEqual(calls, []);
  assert.equal((await edit({ permissions })).sandbox, "workspace-write");
  delete actions.updatePermissions;
  const switched = await edit({ switchProvider: { providerId: "second", confirmed: true } });
  assert.equal(switched.status, "waitingForTurn");
  assert.equal(Object.hasOwn(switched, "transition"), false);
  assert.equal((await edit({ serviceTier: "priority" })).routingVersion, 7);
  assert.deepEqual(calls, [[sessionId, permissions, condition], [sessionId, "second", undefined, 7],
    [sessionId, "serviceTier", "priority", { expectedLogicalSessionId: owner, expectedRoutingVersion: 7 }]]);
  const desktop = { deviceId: "desktop-session-sync", serverId: "target", desktopOwner: true };
  assert.deepEqual(await api.capabilities(desktop, owner, { workspace: true }), capabilities);
  await assert.rejects(api.configuration(desktop, owner, { model: "base" }, () => desktop), { code: "STALE_SESSION_ROUTE" });
  await assert.rejects(api.configuration(desktop, owner, { expectedRoutingVersion: 7, permissions }, () => host),
    { code: "DEVICE_AUTH_CHANGED" });
  for (const change of [{ model: "base" }, { reasoningLevel: "high" }, { serviceTier: "priority" }, { permissions },
    { switchProvider: { providerId: "second", confirmed: true } }]) {
    const remoteResult = await edit(change);
    for (const client of [desktop, { deviceId: "mobile", serverId: "target", pairedDevice: true }]) {
      const result = await api.configuration(client, owner, { expectedRoutingVersion: 7, ...change }, () => client);
      assert.deepEqual(result, remoteResult);
      assert.deepEqual(calls.at(-1), calls.at(-2));
    }
  }
  const paired = { deviceId: "mobile", serverId: "target", pairedDevice: true };
  for (const client of [paired, host]) {
    for (const id of [sessionId, owner]) {
      await api.configuration(client, id, { model: "base" }, () => client);
      assert.deepEqual(calls.at(-1), [sessionId, "model", "base", condition]);
    }
  }
  await assert.rejects(api.configuration(paired, sessionId, { model: "base" }, () => desktop),
    { code: "DEVICE_AUTH_CHANGED" });
});

test("trusted paired devices receive workspace settings with route, device and protected Session checks", async () => {
  const phone = { ...identity, pairedDevice: true, serverId: "target" };
  const owner = "logical:one", sessionId = "session:one";
  const original = { sandbox: "workspace-write", approvalPolicy: "ask-risky" };
  const permissions = { sandbox: "danger-full-access", approvalPolicy: "never" };
  const session = { sessionPurpose: "ordinary", status: "blocked", external: { provider: "engine", ...original } };
  const actions = { switchProvider: { available: true } };
  const calls = [];
  const api = new ClientSessionAPI({ store: {}, imageUploads: {}, messageStore: { initializeReliableMessageSchema() {} },
    readSession: async () => ({ sessionId, session, logical: { logicalSessionId: owner, routingVersion: 7 } }),
    actions: () => actions, composer: { writable: true, providers: () => [],
      updatePermissions: async (...args) => { calls.push(args); return { external: args[1] }; } } });
  const info = await api.capabilities(phone, sessionId, { workspace: true });
  assert.ok(info.workspace);
  assert.equal(info.routingVersion, 7);
  assert.equal(info.approvalPolicy, "ask-risky");
  assert.equal(Object.hasOwn(info, "updatePermissions"), false);
  const input = { expectedRoutingVersion: 7, permissions };
  const post = (body = input, auth = () => phone) => api.configuration(phone, owner, body, auth);
  for (const body of [{ ...input, expectedPermissions: original }, { ...input, model: "other" },
    { ...input, permissions: { ...permissions, approvalPolicy: "invalid" } },
    { ...input, expectedPermissions: { sandbox: "read-only" } }, { ...input, permissions: { ...permissions, provider: "other" } }]) {
    await assert.rejects(post(body), { code: "INVALID_CONFIGURATION" });
  }
  await assert.rejects(post({ switchProvider: { providerId: "other", confirmed: true }, expectedRoutingVersion: 7 }),
    { code: "CONFIRMATION_REQUIRED" });
  await assert.rejects(post(input, () => identity), { code: "DEVICE_AUTH_CHANGED" });
  await assert.rejects(post({ ...input, expectedRoutingVersion: 6 }), { code: "STALE_SESSION_ROUTE" });
  await assert.rejects(api.configuration(phone, sessionId, input, () => phone), { code: "STALE_SESSION_ROUTE" });
  session.sessionPurpose = "coordinationShadow";
  await assert.rejects(post(), { code: "SESSION_KIND_UNSUPPORTED" });
  session.sessionPurpose = "ordinary";
  assert.deepEqual(calls, []);
  api.actions = () => assert.fail("permission edits must not request an action snapshot");
  assert.equal((await post()).sandbox, permissions.sandbox);
  assert.deepEqual(calls, [[sessionId, permissions, { expectedLogicalSessionId: owner, expectedRoutingVersion: 7 }]]);
});

test("composer configuration resolves Session identity and uses neutral callbacks", async () => {
  const f = await fixture();
  try {
    const calls = [];
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      resolveSession: id => id === "logical:test" ? "session:test" : id,
      actions: () => ({ switchModel: { available: true }, switchReasoning: { available: false } }),
      composer: {
        read: async id => ({ currentModel: "model:test", models: [{ id: "model:test", name: "Test", secret: "private" }] }),
        update: async (...args) => calls.push(args)
      } });
    const result = await api.configuration(identity, "logical:test", { model: "model:test" });
    assert.equal(result.sessionId, "session:test");
    assert.equal(result.currentModel, "model:test");
    assert.equal(Object.hasOwn(result.models[0], "secret"), false);
    assert.deepEqual(calls, [["session:test", "model", "model:test"]]);
    await assert.rejects(api.configuration(identity, "session:test", { reasoningLevel: "high" }), { code: "CAPABILITY_UNSUPPORTED" });
    for (const input of [{}, [], { model: "x", source: "admin" }, { provider: "x" }, { model: "" }]) {
      await assert.rejects(api.configuration(identity, "session:test", input), { code: "INVALID_CONFIGURATION" });
    }
    assert.equal(calls.length, 1);
  } finally { await f.close(); }
});

test("production Codex registry and stored Session round-trip mobile Fast selections", async t => {
  const f = await fixture();
  t.after(f.close);
  const providerId = "codex-app-server", sessionId = "session:test";
  f.store.upsertSession({ ...f.store.getSession(sessionId), provider: providerId,
    external: { provider: providerId, threadId: "thread", currentModel: "alternate", currentReasoningLevel: "high" } });
  const applied = [];
  const deferred = [];
  let preparing = 0;
  const { updateCodexProviderConfiguration } = createCodexSessionCommands({
    store: f.store, now: () => new Date().toISOString(), upsertManagedCodexSession: session => f.store.upsertSession(session)
  });
  const registry = createProviderRuntimeRegistryComposition(new Proxy({
    claudeProviderRuntime: { descriptor: { id: "claude-sdk", displayName: "Claude", transport: "acp" } },
    openClackyManager: {}, updateCodexProviderConfiguration,
    prepareCodexProviderExecution: async () => { preparing++; return { prepared: true }; },
    codexRuntime: {
      updateThreadSettings: async (id, options) => applied.push([id, options]),
      configureNextTurn: async (id, options, status) => deferred.push([id, options, status])
    },
    loadCodexModels: async () => ({ currentModel: "base", models: [{ id: "alternate", name: "Other", audioInput: true,
      serviceTiers: [{ id: "priority", name: "Fast", private: "hidden" }] }] })
  }, { get: (target, key) => target[key] ?? (() => assert.fail(String(key))) }));
  const service = new SessionApplicationService({ registry,
    resolveSessionReference: id => ({ sessionId: id, providerSessionId: "thread", providerId,
      metadata: { session: f.store.getSession(id) } })
  });
  const api = new ClientSessionAPI({ store: f.store, ...callbacks,
    actions: session => registry.decorateSession(providerId, session).actions,
    composer: { read: id => service.listModelsForSession(id), update: (id, key, value) => {
      assert.equal(key, "serviceTier");
      return service.switchServiceTier(id, value);
    } }
  });
  assert.equal((await api.capabilities(identity, sessionId)).switchServiceTier.available, true);
  for (const serviceTier of ["priority", "default"]) {
    const config = await api.configuration(identity, sessionId, { serviceTier });
    assert.equal(config.models[0].audioInput, true);
    assert.deepEqual(config.models[0].serviceTiers, [{ id: "priority", name: "Fast" }]);
    assert.equal(config.currentReasoningLevel, "high");
    assert.equal(config.currentServiceTier, serviceTier);
    assert.equal((await api.capabilities(identity, sessionId)).currentServiceTier, serviceTier);
    assert.deepEqual(applied.at(-1), ["thread", { model: "alternate", serviceTier }]);
  }
  for (const [status, serviceTier] of [["running", "priority"], ["blocked", "default"]]) {
    const session = f.store.getSession(sessionId);
    f.store.upsertSession({ ...session, status, external: { ...session.external, activeTurnId: "turn:current" } });
    assert.equal((await api.capabilities(identity, sessionId)).switchServiceTier.available, true);
    const config = await api.configuration(identity, sessionId, { serviceTier });
    assert.equal(config.currentServiceTier, serviceTier);
    assert.equal(config.currentModel, "alternate");
    assert.equal(config.currentReasoningLevel, "high");
    const saved = f.store.getSession(sessionId);
    assert.equal(saved.status, status);
    assert.equal(saved.external.activeTurnId, "turn:current");
    assert.equal(saved.external.currentServiceTier, serviceTier);
    assert.deepEqual(deferred.at(-1), ["thread", { serviceTier }, status]);
  }
  assert.equal(deferred.length, 2);
  assert.equal(preparing, 2);
  const denied = new ClientSessionAPI({ store: f.store, ...callbacks,
    actions: () => ({ switchModel: { available: true }, switchServiceTier: { available: false, reason: "SESSION_BUSY" } }),
    composer: api.composer });
  await assert.rejects(denied.configuration(identity, sessionId, { serviceTier: "priority" }), { code: "SESSION_BUSY" });
  await assert.rejects(api.configuration(identity, sessionId, { serviceTier: "priority", model: "base" }), { code: "INVALID_CONFIGURATION" });
  assert.equal(applied.length, 2);
});

test("commands dispatch once, replay durable receipt and reject changed payload", async () => {
  const f = await fixture();
  try {
    let sends = 0;
    const api = new ClientSessionAPI({ store: f.store, ...callbacks, send: async () => { sends++; } });
    const input = { requestId: "request_123", text: "Hello" };
    const results = await Promise.all([api.command(identity, "session:test", "send", input), api.command(identity, "session:test", "send", input)]);
    assert.equal(sends, 1);
    assert.ok(results.some(r => r.status === "accepted"));
    const restarted = new ClientSessionAPI({ store: f.store, ...callbacks, send: async () => { sends++; } });
    assert.equal((await restarted.command(identity, "session:test", "send", input)).status, "accepted");
    assert.equal(sends, 1);
    await assert.rejects(api.command(identity, "session:test", "send", { ...input, text: "changed" }), { code: "IDEMPOTENCY_CONFLICT" });
    await assert.rejects(() => api.receipt({ ...identity, deviceId: "another" }, input.requestId), { code: "COMMAND_NOT_FOUND" });
    let stops = 0;
    const stopping = new ClientSessionAPI({ store: f.store, ...callbacks, stop: async () => { stops++; } });
    const stop = { requestId: "stop_12345" };
    assert.equal((await stopping.command(identity, "session:test", "stop", stop)).status, "stop_requested");
    await stopping.command(identity, "session:test", "stop", stop);
    assert.equal(stops, 1);
  } finally { await f.close(); }
});

test("provider capabilities and payload boundaries precede execution", async () => {
  const f = await fixture();
  try {
    let calls = 0;
    for (const provider of ["codex", "claude", "openclacky", "future-provider"]) {
      const api = new ClientSessionAPI({ store: f.store, ...callbacks,
        actions: () => ({ send: { available: false, reason: "CAPABILITY_UNSUPPORTED" } }), send: async () => { calls++; } });
      await assert.rejects(api.command(identity, "session:test", "send", { requestId: `request_${provider}`, text: "test" }), { code: "CAPABILITY_UNSUPPORTED" });
    }
    const api = new ClientSessionAPI({ store: f.store, ...callbacks });
    for (const text of ["", "/clear", "a".repeat(16001)]) {
      await assert.rejects(api.command(identity, "session:test", "send", { requestId: "request_123", text }), { code: "INVALID_MESSAGE" });
    }
    await assert.rejects(api.command(identity, "session:test", "send", { requestId: "request_123", text: "test", source: { type: "agent" } }), { code: "INVALID_COMMAND" });
    assert.equal(calls, 0);
  } finally { await f.close(); }
});

test("capabilities carry Session readiness and usage is a sanitized read-only projection", async () => {
  const f = await fixture();
  try {
    const plain = new ClientSessionAPI({ store: f.store, ...callbacks });
    const withoutReadiness = (await plain.capabilities(identity, "session:test"));
    assert.equal(withoutReadiness.readiness, null);
    assert.equal(withoutReadiness.notReadyReason, null);
    await assert.rejects(plain.usage(identity, "session:test"), { code: "CAPABILITY_UNSUPPORTED" });

    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      readiness: () => ({ readiness: "not_ready", notReadyReason: { code: "PROVIDER_INITIALIZING", message: "starting", retryable: true, secret: "private" } }),
      usage: async () => ({ account: { available: true, provider: "codex", model: "gpt-5", token: "private",
        rateLimits: { limitId: "default", limitName: "gpt-5", primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1700000000, raw: {} }, secondary: null },
        rateLimitsByLimitId: { default: { limitId: "default", primary: { usedPercent: "bad" } }, broken: "no" },
        rateLimitResetCredits: { availableCount: 2, privateField: "private", credits: [
          { id: "credit:one", resetType: "codexRateLimits", status: "available", grantedAt: 1700000000,
            expiresAt: 1701000000, title: "Full reset", description: "One use", token: "private" }
        ] } },
        context: { usedTokens: 1200, contextWindow: 4000, remainingTokens: 2800, usedPercent: 30, trace: "private" },
        resetForecast: { forecast: { url: "https://example.invalid" } } }) });
    const capabilities = (await api.capabilities(identity, "session:test"));
    assert.equal(capabilities.readiness, "not_ready");
    assert.deepEqual(capabilities.notReadyReason, { code: "PROVIDER_INITIALIZING", message: "starting", retryable: true });
    const ready = new ClientSessionAPI({ store: f.store, ...callbacks,
      readiness: () => ({ readiness: "ready", notReadyReason: { code: "STALE", message: "ignored" } }) });
    assert.equal((await ready.capabilities(identity, "session:test")).readiness, "ready");
    assert.equal((await ready.capabilities(identity, "session:test")).notReadyReason, null);
    const waiting = new ClientSessionAPI({ store: f.store, ...callbacks,
      readiness: () => ({ readiness: "ready", executionWait: { reason: "WORKTREE_INTEGRATION_IN_PROGRESS",
        jobId: "job", worktreeId: "tree", message: "waiting", privateField: "private" } }) });
    assert.deepEqual((await waiting.capabilities(identity, "session:test")).executionWait, {
      reason: "WORKTREE_INTEGRATION_IN_PROGRESS", jobId: "job", worktreeId: "tree", message: "waiting"
    });
    assert.equal((await waiting.capabilities(identity, "session:test")).readiness, "ready",
      "waiting for execution must not disable durable message admission");

    const usage = await api.usage(identity, "session:test");
    assert.deepEqual(usage, { schemaVersion: 1, sessionId: "session:test",
      route: { providerId: "codex-app-server", modelId: null, bindingId: null, routingVersion: null },
      accountFresh: null,
      context: { usedTokens: 1200, contextWindow: 4000, remainingTokens: 2800, usedPercent: 30 },
      account: { available: true, provider: "codex", model: "gpt-5",
        rateLimitResetCredits: { availableCount: 2, credits: [
          { id: "credit:one", resetType: "codexRateLimits", status: "available", grantedAt: 1700000000,
            expiresAt: 1701000000, title: "Full reset", description: "One use" }
        ] },
        rateLimits: { limitId: "default", limitName: "gpt-5",
          primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1700000000 }, secondary: null },
        rateLimitsByLimitId: { default: { limitId: "default", limitName: null,
          primary: { usedPercent: null, windowDurationMins: null, resetsAt: null }, secondary: null } } } });
    await assert.rejects(api.usage(identity, "session:missing"), { code: "SESSION_NOT_AVAILABLE" });
  } finally { await f.close(); }
});

test("paired-client quota verification requires a fresh provider-neutral account read", async () => {
  const f = await fixture();
  try {
    const reads = [];
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      usage: async (_sessionId, options) => {
        reads.push(options);
        return { accountFresh: true, account: { available: true, provider: "codex" } };
      } });
    const result = await api.usage(identity, "session:test", { freshAccount: true });
    assert.equal(result.accountFresh, true);
    assert.deepEqual(reads, [{ requireFreshAccount: true }]);
  } finally { await f.close(); }
});

test("uncertain dispatch is never automatically replayed; reads project only public message fields", async () => {
  const f = await fixture();
  try {
    let calls = 0;
    const api = new ClientSessionAPI({ store: f.store, ...callbacks, send: async () => { calls++; throw new Error("secret provider detail"); } });
    const input = { requestId: "request_123", text: "test" };
    assert.equal((await api.command(identity, "session:test", "send", input)).status, "unknown");
    await api.command(identity, "session:test", "send", input);
    assert.equal(calls, 1);
    const page = await api.messages(identity, "session:test", new URLSearchParams());
    assert.equal(page.items[0].text, "hello");
    assert.equal(page.items[0].userMessageStatus, "processing");
    assert.equal(page.items[0].queuePosition, 2);
    assert.equal(Object.hasOwn(page.items[0], "secret"), false);
    const history = new ClientSessionAPI({ store: f.store, ...callbacks, readWindow: async () => ({
      revision: 5, hasEarlier: true, items: ["older", "previous", "anchor", "newer"].map(id => ({ id, type: "userMessage", text: id }))
    }) });
    const older = await history.messages(identity, "session:test", new URLSearchParams("before=anchor&limit=2"));
    assert.deepEqual(older.items.map(item => item.id), ["older", "previous"]);
    assert.equal(older.nextBefore, "older");
    await assert.rejects(api.messages(identity, "session:test", new URLSearchParams("before=missing")), { code: "ANCHOR_NOT_FOUND" });
    await assert.rejects(api.messages(identity, "session:test", new URLSearchParams("limit=100")), { code: "INVALID_LIMIT" });
  } finally { await f.close(); }
});

test("message windows preserve authoritative identity and paginate from the authoritative boundary", async () => {
  const f = await fixture();
  try {
    const api = new ClientSessionAPI({ store: f.store, ...callbacks, readWindow: async () => ({
      revision: 8,
      hasEarlier: true,
      items: ["boundary", "base-one", "base-two"].map(id => ({ id, type: "agentMessage", text: id })),
      authoritativeItemIds: ["base-one", "base-two"],
      supplementalItemIds: ["boundary"]
    }) });
    const page = await api.messages(identity, "session:test", new URLSearchParams());
    assert.equal(page.schemaVersion, 2);
    assert.deepEqual(page.authoritativeItemIds, ["base-one", "base-two"]);
    assert.deepEqual(page.supplementalItemIds, ["boundary"]);
    assert.equal(page.nextBefore, "base-one");
  } finally { await f.close(); }
});

test("stable logical Session ids resolve to the current executable Session", async () => {
  const f = await fixture();
  try {
    const calls = [];
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      resolveSession: id => id === "logical:test" ? "session:test" : id,
      readWindow: async id => {
        calls.push(id);
        return { revision: 1, hasEarlier: false, items: [] };
      },
      send: async id => { calls.push(id); } });
    const page = await api.messages(identity, "logical:test", new URLSearchParams());
    assert.equal(page.sessionId, "session:test");
    assert.equal((await api.capabilities(identity, "logical:test")).sessionId, "session:test");
    const receipt = await api.command(identity, "logical:test", "send",
      { requestId: "logical_request", text: "Hello" });
    assert.equal(receipt.sessionId, "session:test");
    assert.deepEqual(calls, ["session:test", "session:test"]);
  } finally { await f.close(); }
});

test("read receipts acknowledge an exact rendered cursor and publish through the host callback", async () => {
  const f = await fixture();
  try {
    f.store.appendSessionEvent({ sessionId: "session:test", eventId: "event:agent-1", type: "AgentTurnCompleted",
      payload: { hasAgentMessage: true }, source: "test" });
    const published = [];
    const api = new ClientSessionAPI({ store: f.store, ...callbacks, markRead: (sessionId, through) => {
      const receipt = f.store.markSessionMessagesRead(sessionId, through);
      published.push([sessionId, through]);
      return receipt;
    } });
    const latest = f.store.lastAgentMessageSequence("session:test");
    const receipt = await api.readReceipt(identity, "session:test", { throughSequence: latest });
    assert.equal(receipt.schemaVersion, 1);
    assert.equal(receipt.sessionId, "session:test");
    assert.equal(receipt.lastReadMessageSequence, latest);
    assert.deepEqual(published, [["session:test", latest]]);
    await assert.rejects(() => api.readReceipt(identity, "session:test", { throughSequence: latest + 1 }), { code: "INVALID_READ_SEQUENCE", status: 409 });
    for (const input of [{}, { throughSequence: -1 }, { throughSequence: "1" }, { throughSequence: 0, extra: true }]) {
      await assert.rejects(() => api.readReceipt(identity, "session:test", input), { code: "INVALID_READ_SEQUENCE", status: 400 });
    }
    await assert.rejects(() => api.readReceipt(identity, "session:missing", { throughSequence: 0 }), { code: "SESSION_NOT_AVAILABLE" });
  } finally { await f.close(); }
});

test("imageView attachments survive history and realtime projection and use Session-owned image reads", async () => {
  const f = await fixture();
  try {
    const resources = new ChatResourceService({ environmentRoot: f.directory });
    await resources.initialize();
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
    const attachment = await resources.importImageData({ sessionId: "session:test" }, png, "qr.png");
    const item = { id: "qr", type: "imageView", turnId: "turn", text: "/host/qr.png",
      images: [{ ...attachment, originalPath: "/host/qr.png" }] };
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      readWindow: async () => ({ revision: 2, hasEarlier: false, items: [item] }),
      images: { available: () => true, read: (sessionId, path) => resources.readImage({ sessionId }, path) } });
    api.store.sessionTimelineChangesAfter = () => ({ snapshotRequired: false, baseRevision: 1,
      revision: 2, currentRevision: 2, hasMore: false,
      changes: [{ revision: 2, itemId: item.id, operation: "upsert", item }] });
    const history = await api.messages(identity, "session:test", new URLSearchParams());
    const delta = await api.realtimeTimeline(identity, "session:test", 1, { includeDetail: false });
    const snapshot = await api.realtimeTimeline(identity, "session:test", null, { includeDetail: false });
    assert.deepEqual(delta.changes[0].item, history.items[0]);
    assert.deepEqual(snapshot.messages.items[0], history.items[0]);
    assert.equal(history.items[0].type, "imageView");
    assert.equal(history.items[0].images.length, 1);
    assert.equal(Object.hasOwn(history.items[0].images[0], "originalPath"), false);
    const downloaded = await api.image(identity, "session:test", new URLSearchParams({ path: attachment.managedPath }));
    assert.deepEqual(downloaded.data, png);
    assert.equal(downloaded.contentType, "image/png");
    const foreign = await resources.importImageData({ sessionId: "session:other" }, png, "qr.png");
    await assert.rejects(api.image(identity, "session:test", new URLSearchParams({ path: foreign.managedPath })),
      { code: "IMAGE_NOT_AVAILABLE", status: 404 });
    await resources.removeUnsentImage({ sessionId: "session:test" }, attachment.managedPath);
    await assert.rejects(api.image(identity, "session:test", new URLSearchParams({ path: attachment.managedPath })),
      { code: "IMAGE_NOT_AVAILABLE", status: 404 });
  } finally { await f.close(); }
});

test("message attachments project managed paths only and stream through the owned image callback", async () => {
  const f = await fixture();
  try {
    const reads = [];
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      readWindow: async () => ({ revision: 6, hasEarlier: false, items: [
        { id: "m:1", type: "userMessage", text: "see", images: [
          { managedPath: "chat-resources/session/a.png", originalPath: "/Users/me/secret.png", fileName: "a.png", mimeType: "image/png", byteLength: 12 },
          { originalPath: "/Users/me/only-original.png" }, null, { managedPath: "" },
        ] },
        { id: "m:2", type: "agentMessage", text: "none", images: "invalid" },
      ] }),
      images: { available: () => true, import: async () => ({}), read: async (sessionId, managedPath) => {
        reads.push([sessionId, managedPath]);
        if (managedPath.endsWith("missing.png")) { const error = new Error("missing"); error.code = "CHAT_IMAGE_MISSING"; error.statusCode = 404; throw error; }
        if (managedPath.startsWith("chat-resources/other")) { const error = new Error("foreign"); error.code = "CHAT_IMAGE_FORBIDDEN"; error.statusCode = 403; throw error; }
        return { data: Buffer.from("png-bytes"), mimeType: "image/png", byteLength: 9 };
      } } });
    const { items } = await api.messages(identity, "session:test", new URLSearchParams());
    assert.deepEqual(items[0].images, [{ managedPath: "chat-resources/session/a.png", fileName: "a.png", mimeType: "image/png", byteLength: 12 }]);
    assert.equal(Object.hasOwn(items[0].images[0], "originalPath"), false);
    assert.deepEqual(items[1].images, []);

    const image = await api.image(identity, "session:test", new URLSearchParams({ path: "chat-resources/session/a.png" }));
    assert.equal(image.contentType, "image/png");
    assert.equal(image.byteLength, 9);
    assert.equal(image.data.toString(), "png-bytes");
    assert.deepEqual(reads, [["session:test", "chat-resources/session/a.png"]]);
    await assert.rejects(api.image(identity, "session:test", new URLSearchParams({ path: "chat-resources/session/missing.png" })), { code: "IMAGE_NOT_AVAILABLE", status: 404 });
    // Foreign Sessions' paths read as absent, never as forbidden.
    await assert.rejects(api.image(identity, "session:test", new URLSearchParams({ path: "chat-resources/other/a.png" })), { code: "IMAGE_NOT_AVAILABLE", status: 404 });
    for (const query of [new URLSearchParams(), new URLSearchParams({ path: "" }), new URLSearchParams([["path", "a"], ["path", "b"]]), new URLSearchParams({ path: "a", extra: "1" })]) {
      await assert.rejects(api.image(identity, "session:test", query), { status: query.get("path") === "" ? 404 : 400 });
    }
    await assert.rejects(api.image(identity, "session:missing", new URLSearchParams({ path: "a" })), { code: "SESSION_NOT_AVAILABLE" });
    const noImages = new ClientSessionAPI({ store: f.store, ...callbacks });
    await assert.rejects(noImages.image(identity, "session:test", new URLSearchParams({ path: "a" })), { code: "IMAGE_NOT_AVAILABLE", status: 404 });
  } finally { await f.close(); }
});


test("paired cleanup reads remain available after the Task is gone and reject invalid IDs", async () => {
  const receiver = { store: { getWorkerSessionDeletionOperation: id => id === "operation:one" ? {
    operationId: id, workerSessionId: "deleted-task", state: "succeeded", stage: "completed", createdAt: "2026-10-07T00:00:00.000Z"
  } : null } };
  const read = id => ClientSessionAPI.prototype.workerSessionDeletionNotification.call(receiver, { deviceId: "paired" }, id);
  assert.equal((await read("operation:one")).notification.status, "completed");
  await assert.rejects(() => read("missing"), { code: "TASK_DELETE_OPERATION_NOT_FOUND" });
  await assert.rejects(() => read(""), { code: "INVALID_OPERATION_ID" });
  await assert.rejects(() => read("x".repeat(513)), { code: "INVALID_OPERATION_ID" });
});

test("device keeps checklist child links and strips undeclared assignment fields", async () => {
  const f = await fixture();
  try {
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      readWindow: async () => ({ revision: 2, hasEarlier: false, items: [
        { id: "checklist:parent", turnId: "turn:one", type: "executionChecklist", text: "Checklist",
          executionPlan: { schemaVersion: 1, workerSessionId: "session:parent", planId: "checklist:parent", revision: 2,
            lifecycle: "active", closed: true, steps: [{ stepId: "step:one", text: "API", status: "inProgress",
              assignment: { workerSessionId: "session:child", dispatchId: "dispatch:one", title: "API child", status: "running",
                sessionId: "session:child", secret: "private" } }] } }
      ] }) });
    const page = await api.messages(identity, "session:test", new URLSearchParams());
    assert.equal(page.items[0].executionPlan.closed, true);
    const link = page.items[0].executionPlan.steps[0].assignment;
    assert.equal(link.workerSessionId, "session:child"); assert.equal(link.status, "running");
    assert.equal(link.secret, undefined);
  } finally { await f.close(); }
});

test("paired replies expose only the explicit association and exact bounded navigation", async () => {
  const f = await fixture();
  try {
    const calls = [];
    const api = new ClientSessionAPI({ store: f.store, ...callbacks, readWindow: async (id, input) => {
      calls.push(input); return { revision: 4, hasEarlier: true, items: [
        { id: "question", type: "userMessage", text: "question" },
        { id: "reply", type: "agentMessage", text: "answer", rawMetadataJSON: JSON.stringify({ requestId: "request:1",
          replyToMessageId: "question", sourceSessionId: "logical:shadow", private: "secret" }) }
      ] };
    } });
    const page = await api.messages(identity, "session:test", new URLSearchParams({ around: "question" }));
    assert.equal(calls[0].anchorId, "question"); assert.equal(calls[0].after, 15); assert.equal(calls[0].limit, 31);
    assert.deepEqual(page.items.map(item => item.id), ["question", "reply"]);
    assert.equal(page.items[1].replyAssociation.replyToMessageId, "question");
    assert.equal(Object.hasOwn(page.items[1], "rawMetadataJSON"), false);
    assert.ok(!JSON.stringify(page).includes("secret"));
    await assert.rejects(api.messages(identity, "session:test", new URLSearchParams({ around: "question", before: "reply" })), { code: "INVALID_QUERY" });
    await assert.rejects(api.messages(identity, "session:test", new URLSearchParams({ around: "unknown" })), { code: "ANCHOR_NOT_FOUND" });
  } finally { await f.close(); }
});

test("paired collaboration cards preserve minimal provenance without exposing raw metadata", async () => {
  const f = await fixture();
  try {
    const api = new ClientSessionAPI({ store: f.store, ...callbacks,
      readWindow: async () => ({ revision: 1, items: [
        { id: "summary", type: "agentMessage", text: "result", rawMetadataJSON: JSON.stringify({executionMode:"shadow_report", sourceSessionId:"private", progressBatchId:"batch:1"}) },
        { id: "delivery", type: "agentMessage", text: "delivered", rawMetadataJSON: JSON.stringify({progressBatchId:"batch:1"}) },
        { id: "ordinary", type: "agentMessage", text: "**后台汇总**\n\nordinary" }
      ] }) });
    const {items} = await api.messages(identity, "session:test", new URLSearchParams());
    assert.deepEqual(items[0].coordinationEvent, {kind:"summary",batchId:"batch:1"});
    assert.deepEqual(items[1].coordinationEvent, {kind:"delivery",batchId:"batch:1"});
    assert.equal(items[2].coordinationEvent, undefined);
    assert.equal(items[0].rawMetadataJSON, undefined);
  } finally { await f.close(); }
});

test("legacy summary envelopes override delivery fallback on paired clients",async()=>{
 const f=await fixture();try{
 const nested=JSON.stringify({progressBatchId:"batch:one",rawMetadataJSON:JSON.stringify({executionMode:"shadow_report",progressBatchId:"batch:one"})});
 const api=new ClientSessionAPI({store:f.store,...callbacks,readWindow:async()=>({revision:1,items:[
  {id:"shadow-report:old",type:"agentMessage",text:"summary",rawMetadataJSON:nested},
  {id:"coordination-summary:batch:one:0",type:"agentMessage",text:"phase",rawMetadataJSON:JSON.stringify({progressBatchId:"batch:one"})}
 ]})});
 const page=await api.messages(identity,"session:test",new URLSearchParams());
 assert.deepEqual(page.items.map(item=>item.coordinationEvent.kind),["summary","summary"]);
 }finally{await f.close();}
});


test("host failure and receipt metadata are public without leaking diagnostics",async()=>{
 const f=await fixture();try{
 const api=new ClientSessionAPI({store:f.store,...callbacks,readWindow:async()=>({revision:1,items:[
 {id:"f",type:"agentMessage",text:"failed",rawMetadataJSON:JSON.stringify({coordinationEvent:{kind:"failure",errorCode:"private-debug",batchId:null}})}]})});
 const page=await api.messages(identity,"session:test",new URLSearchParams());
 assert.deepEqual(page.items[0].coordinationEvent,{kind:"failure",batchId:null,errorCode:"private-debug"});
 assert.equal(page.items[0].rawMetadataJSON,undefined);
 }finally{await f.close();}
});

test('historical item-wrapped coordination events keep card type and reply association on paired clients',async()=>{
 const f=await fixture();try{
 const kinds=['summary','failure','receipt','delivery','decision'];
 const metadata=kind=>({coordinationEvent:{kind,batchId:'batch:history',requestId:'request:one',sessionId:'logical:main',phase:'reading',retryable:true},requestId:'request:one',replyToMessageId:'question:one',sourceSessionId:'logical:shadow',private:'do-not-publish'});
 const wrap=value=>JSON.stringify({id:'historical:item',type:'agentMessage',rawMetadataJSON:value});
 const api=new ClientSessionAPI({store:f.store,...callbacks,readWindow:async()=>({revision:1,items:[
  ...kinds.map(kind=>({id:kind,type:'agentMessage',text:'historical body',rawMetadataJSON:wrap(wrap(JSON.stringify(metadata(kind))))})),
  {id:'ordinary',type:'agentMessage',text:'**后台汇总**\n\n普通模型回复',rawMetadataJSON:wrap(JSON.stringify({text:'请求处理失败'}))}
 ]})});
 const page=await api.messages(identity,'session:test',new URLSearchParams());
 for(const [i,kind]of kinds.entries()){
  assert.equal(page.items[i].coordinationEvent.kind,kind);
  assert.equal(page.items[i].coordinationEvent.requestId,'request:one');
  assert.equal(page.items[i].replyAssociation.replyToMessageId,'question:one');
  assert.equal(page.items[i].rawMetadataJSON,undefined);
 }
 assert.equal(page.items.at(-1).coordinationEvent,undefined);
 assert.ok(!JSON.stringify(page).includes('do-not-publish'));
 }finally{await f.close();}
});


test("paired verification pause is explicitly projected as a special card with exact instruction association",async()=>{
  const f=await fixture();
  try{
    const api=new ClientSessionAPI({store:f.store,...callbacks,readWindow:async()=>({revision:1,items:[{id:'budget:pause',type:'agentMessage',text:'Paused',rawMetadataJSON:JSON.stringify({coordinationEvent:{kind:'verification_budget',sessionId:'logical:s',instructionId:'instruction:one'},privateMetadata:'do not expose'})}]})});
    const page=await api.messages(identity,'session:test',new URLSearchParams());
    assert.equal(page.items[0].coordinationEvent.kind,'verification_budget');
    assert.equal(page.items[0].coordinationEvent.instructionId,'instruction:one');
    assert.equal(page.items[0].rawMetadataJSON,undefined);
    assert.doesNotMatch(JSON.stringify(page),/privateMetadata/);
  }finally{await f.close();}
});


test("paired clients receive the bounded structured pause reason without private source fields",async()=>{
  const f=await fixture();try{
    const api=new ClientSessionAPI({store:f.store,...callbacks,readWindow:async()=>({revision:1,items:[{id:'m',type:'userMessage',text:'继续',status:'queued',userMessageStatus:'paused',operationId:'m',executionBlock:{code:'VERIFICATION_BUDGET_EXHAUSTED',kind:'paused',message:'预算用尽',instructionId:'i',sessionId:'logical:p',secret:'private'}}]})});
    const page=await api.messages(identity,'session:test',new URLSearchParams());
    assert.equal(page.items[0].userMessageStatus,'paused');assert.equal(page.items[0].executionBlock.code,'VERIFICATION_BUDGET_EXHAUSTED');
    assert.equal(page.items[0].queuedMessageOperationId,'m');assert.equal(page.items[0].executionBlock.secret,undefined);
  }finally{await f.close();}
});


test("shared sync message projection preserves handlers alongside reliable message identity", () => {
  const messageHandlers = [{ id: "child", title: "Worker", state: "running" }];
  const input = { id: "message", type: "userMessage", text: "work", messageHandlers,
    rawMetadataJSON: JSON.stringify({ commandId: "command", clientMessageId: "client" }) };
  const projected = publicClientMessage(input);
  assert.deepEqual(projected.messageHandlers, messageHandlers);
  assert.equal(projected.commandId, "command");
  assert.equal(projected.clientMessageId, "client");
  assert.equal(publicClientMessage({ ...input, type: "agentMessage" }).messageHandlers, undefined);
  assert.equal(publicClientMessage({ ...input, messageHandlers: [] }).messageHandlers, undefined);
});

test("retired two-step creation permissions are rejected", async () => {
  const api = new ClientSessionAPI({ store: {}, imageUploads: {}, messageStore: { initializeReliableMessageSchema() {} },
    readSession: async () => ({ sessionId: "session:new", session: { external: { provider: "engine" } },
      logical: { logicalSessionId: "logical:new", routingVersion: 3 } }),
    composer: { writable: true, updatePermissions: () => assert.fail("unexpected write") } });
  await assert.rejects(api.configuration(identity, "logical:new", {
    initialPermissions: { requestId: "create_123", providerId: "engine", sandbox: "read-only", approvalPolicy: "on-request" }
  }, () => identity), { code: "INVALID_CONFIGURATION" });

});

test("creation rejects nested permissions and rechecks identity before admission", async () => {
  const api = new ClientSessionAPI({ store: {}, imageUploads: {}, messageStore: {},
    admitReliableMessage: () => assert.fail("unexpected admission") });
  const prepare = message => api.prepareCreationMessage(identity, { initialMessage: message }, () => ({ deviceId: "other" }));
  assert.throws(() => prepare({ text: "Hello", permissions: { sandbox: "read-only", approvalPolicy: "on-request" } }), { code: "INVALID_MESSAGE" });
  await assert.rejects(prepare({ text: "Hello" })({ id: "new" }), { code: "INVALID_CREDENTIAL" });
});

test("guarded permission edits require a writable target and recheck the exact permission revision", async () => {
  const host = {...identity, desktopOwner:true, serverId:"host"};
  const paired = {...identity, pairedDevice:true, serverId:"peer"};
  const session = { sessionPurpose:"ordinary", external:{provider:"engine",sandbox:"read-only",approvalPolicy:"on-request"} };
  const calls = [];
  const api = new ClientSessionAPI({store:{},imageUploads:{},messageStore:{initializeReliableMessageSchema(){}},
    actions:()=>({}),readSession:async()=>({sessionId:"active",session,logical:{logicalSessionId:"owner",routingVersion:3}}),
    composer:{writable:true,supportsPermissions:id=>id==="engine",updatePermissions:async(...args)=>calls.push(args)}});
  const control = async (principal,ownerWrites=true) => (await api.capabilities(principal,"active",{ownerWrites})).permissionControl;
  assert.equal(await control(host,false),undefined);
  assert.equal(await control(identity),undefined);
  assert.equal((await control(paired)).mode,"preset");
  const {mode,revision} = await control(host);
  assert.equal(mode,"custom");
  const next = {expectedRoutingVersion:3,expectedPermissionRevision:revision,permissions:{sandbox:"workspace-write",approvalPolicy:"ask-risky"}};
  await assert.rejects(api.configuration(paired,"owner",next,()=>paired),{code:"INVALID_CONFIGURATION"});
  await assert.rejects(api.configuration(host,"owner",next,()=>paired),{code:"DEVICE_AUTH_CHANGED"});
  session.external.approvalPolicy = "never";
  await assert.rejects(api.configuration(host,"owner",next,()=>host),{code:"SESSION_PERMISSIONS_CHANGED"});
  session.external.approvalPolicy = "on-request";
  session.external.provider="restricted";
  assert.equal(await control(host),undefined);
  await assert.rejects(api.configuration(host,"owner",next,()=>host),{code:"CAPABILITY_UNSUPPORTED"});
  session.external.provider="engine";
  assert.equal(calls.length,0);
  await api.configuration(host,"owner",next,()=>host);
  assert.deepEqual(calls,[["active",next.permissions,{expectedLogicalSessionId:"owner",expectedRoutingVersion:3,expectedPermissionRevision:revision}]]);
});
