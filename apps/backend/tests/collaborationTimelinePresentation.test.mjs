import test from "node:test";
import assert from "node:assert/strict";
import { createCollaborationTimelinePresentation } from "../src/collaboration/collaborationTimelinePresentation.mjs";

function fixture() {
  const logical = new Map([
    ["sender", { legacySessionId: "legacy-sender", sessionName: "Sender logical" }],
    ["recipient", { legacySessionId: "legacy-recipient", sessionName: "Recipient logical" }]
  ]);
  const sessions = new Map([
    ["legacy-sender", { title: "Sender", agentId: "agent-s", projectId: "work-s", workerSessionId: "sender", sessionKind: "worker" }],
    ["legacy-recipient", { title: "Recipient", agentId: "agent-r", projectId: "work-r", workerSessionId: "recipient", sessionKind: "worker" }]
  ]);
  const deliveries = new Map();
  const store = {
    selectOne: () => null,
    getSessionItem: () => null,
    getLogicalSession: id => logical.get(id),
    getLogicalSessionByLegacySessionId: id => [...logical.values()].find(row => row.legacySessionId === id),
    getSession: id => sessions.get(id),
    getAgent: id => ({ name: id }),
    getWorkerSession: id => ({ id, collaboration_relation: "delegated" }),
    getProject: id => ({ name: id })
  };
  const api = createCollaborationTimelinePresentation({
    store,
    collaborationCore: {
      hasWorkerSession: id => id === "request",
      getDeliveryEnvelope: id => deliveries.get(id),
      getAgent: id => ({ name: id })
    },
    sessionChannelService: { getDeliveryEnvelope: id => deliveries.get(id) }
  });
  return { api, deliveries, logical };
}

test("user work preserves canonical message identity, queue and error metadata", () => {
  const { api } = fixture();
  assert.equal(api.agentWorkTimelineItem(null, "recipient"), null);
  const item = api.agentWorkTimelineItem({
    operationId: "work", kind: "user", status: "failed", text: "hello", lastError: "offline",
    source: { type: "feishu", messageId: "message", messageContent: { images: ["image"] } }
  }, "recipient", "2");
  assert.equal(item.id, "message");
  assert.equal(item.turnId, "work:work");
  assert.equal(item.title, "IMgateway");
  assert.equal(item.userMessageStatus, "failed");
  assert.equal(item.queuePosition, null);
  assert.equal(item.feishuVisibility, "hidden");
  assert.equal(item.processingError, "offline");
  assert.deepEqual(item.images, ["image"]);
});

test("unverified collaboration and channel deliveries remain diagnostic system events", () => {
  const { api } = fixture();
  const base = { operationId: "work", kind: "collaboration", status: "queued", text: "untrusted" };
  const channel = api.agentWorkTimelineItem({ ...base, source: { type: "session_channel" } }, "recipient");
  assert.equal(channel, null);
  const legacy = api.agentWorkTimelineItem({ ...base, source: { type: "collaboration" } }, "recipient");
  assert.equal(legacy.presentationRole, "system_event");
});

test("channel inbound input stays in the mailbox instead of becoming a user message", () => {
  const { api, deliveries, logical } = fixture();
  deliveries.set("delivery", {
    channel: { channelId: "channel" },
    message: {
      senderSessionId: "sender", recipientSessionId: "recipient", body: "verified",
      resourceContext: { sender: { projectId: "work-s", workerSessionId: "sender" }, recipient: { projectId: "work-r" } }
    }
  });
  logical.get("sender").sessionName = "Updated";
  const item = api.agentWorkTimelineItem({
    operationId: "work", kind: "collaboration", status: "running", deliveryId: "delivery",
    source: { type: "session_channel" }
  }, "recipient");
  assert.equal(item, null);
});

test("outbound channel projection keeps sender identity and resource context precedence", () => {
  const { api } = fixture();
  assert.equal(api.sessionChannelMessageTimelineItem({}, "sender"), null);
  const item = api.sessionChannelMessageTimelineItem({
    channel: { channelId: "channel" },
    message: {
      messageId: "message", senderSessionId: "sender", recipientSessionId: "recipient", body: "hello",
      resourceContext: { sender: { projectId: "recorded-work", workerSessionId: "recorded-task" } }
    }
  }, "sender");
  assert.equal(item.id, "session-channel-message:message:outbound");
  assert.equal(item.collaborationDirection, "outbound");
  assert.equal(item.collaborationSourceProjectId, "recorded-work");
  assert.equal(item.collaborationSourceWorkerSessionId, "recorded-task");
  assert.equal(item.collaborationSenderAgentId, "agent-s");
  assert.equal(item.productSessionId, "sender");
});

test("confirmation projections retain distinct authorization contracts and fallback titles", () => {
  const { api } = fixture();
  assert.equal(api.sessionChannelAuthorizationTimelineItem({}, "sender"), null);
  const channel = api.sessionChannelAuthorizationTimelineItem({
    requestId: "request", requestingSessionId: "sender", requestedRecipientSessionId: "recipient",
    status: "approved", request: { summary: "Approve" }
  }, "sender");
  assert.equal(channel.turnStatus, "completed");
  assert.equal(channel.collaborationAuthorizationKind, "session_channel");
  assert.equal(channel.collaborationRecipientSessionTitle, "Recipient logical");
  assert.equal(channel.collaborationSourceProjectName, "work-s");
  assert.equal(channel.collaborationTargetWorkerSessionId, "recipient");
});


test("budget dispatch pause is structured and terminal failure takes precedence",()=>{
  const {api}=fixture();
  const task={operationId:'m',kind:'user',text:'继续',status:'queued',source:{type:'desktop',dispatchBlock:{code:'VERIFICATION_BUDGET_EXHAUSTED',kind:'paused',message:'预算用尽',instructionId:'i',sessionId:'logical:p'}}};
  const paused=api.agentWorkTimelineItem(task,'recipient',2);
  assert.equal(paused.userMessageStatus,'paused');assert.equal(paused.queuePosition,null);
  assert.equal(paused.executionBlock.instructionId,'i');
  const failed=api.agentWorkTimelineItem({...task,status:'failed',lastError:'restart interrupted'},'recipient',2);
  assert.equal(failed.userMessageStatus,'failed');assert.equal(failed.executionBlock.kind,'settled');
});

test("failed new Session confirmation shows the target title and reason before the description", () => {
  const {api} = fixture();
  const card = api.sessionChannelAuthorizationTimelineItem({requestId:"r",requestingSessionId:"sender",
    request:{title:"HA-ViD",body:"运行测试"},status:"failed",failure:{code:"START_FAILED",message:"启动失败 password=test-secret"}},"sender");
  assert.equal(card.turnStatus,"failed");
  assert.equal(card.collaborationTaskTitle,"HA-ViD");
  assert.equal(card.presentationText,"启动失败 password=[REDACTED] · START_FAILED\n\n运行测试");
});
