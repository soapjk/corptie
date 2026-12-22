import assert from "node:assert/strict";
import test from "node:test";
import { FeishuGatewayManager } from "../src/feishu/feishuGatewayManager.mjs";
import {
  buildAgentPickerCard,
  buildApprovalCard,
  buildCollaborationConfirmationCard,
  buildCollaborationMessageCard,
  buildCreateConfirmationCard,
  buildMessageCard,
  buildSessionListCard,
  buildWorkspacePickerCard
} from "../src/feishu/feishuPresentation.mjs";

function cardButtons(card) {
  return card.body.elements.flatMap((element) =>
    (element.columns ?? []).flatMap((column) => column.elements ?? [])
  ).filter((element) => element.tag === "button");
}

test("approval cards send explicit approve and deny callbacks", () => {
  const card = buildApprovalCard({
    sessionId: "codex:thread-a",
    sessionTitle: "修复聊天滚动逻辑",
    item: {
      id: "approval-a",
      type: "approval",
      text: "Codex wants to run npm test",
      options: [
        { id: "approved", label: "Approve", role: "approve", index: 0 },
        { id: "denied", label: "Deny", role: "deny", index: 1 }
      ]
    }
  });

  const buttons = cardButtons(card);
  assert.equal(card.header.template, "orange");
  assert.equal(card.header.title.content, "修复聊天滚动逻辑");
  assert.equal(card.header.subtitle.content, "Corptie · 需要权限审批");
  assert.deepEqual(buttons.map((button) => button.text.content), ["Approve", "Deny"]);
  assert.deepEqual(buttons.map((button) => button.behaviors[0].value), [
    {
      corptie_action: "respond_approval",
      session_id: "codex:thread-a",
      choice_id: "approval-a",
      item_type: "approval",
      option_id: "approved",
      option_index: 0,
      option_role: "approve"
    },
    {
      corptie_action: "respond_approval",
      session_id: "codex:thread-a",
      choice_id: "approval-a",
      item_type: "approval",
      option_id: "denied",
      option_index: 1,
      option_role: "deny"
    }
  ]);
});

test("collaboration confirmation cards send explicit confirm and reject callbacks", () => {
  const card = buildCollaborationConfirmationCard({
    sessionId: "codex:thread-a",
    sessionTitle: "发起方会话",
    item: {
      type: "collaborationConfirmation", collaborationAuthorizationKind: "session_channel",
      collaborationConfirmationId: "confirmation-a",
      collaborationConfirmationStatus: "pending",
      collaborationInitiatorSessionId: "session:checkout",
      collaborationInitiatorSessionTitle: "结算会话",
      collaborationSourceProjectId: "work:checkout",
      collaborationSourceProjectName: "结算稳定性",
      collaborationTargetProjectId: "work:payments",
      collaborationTargetProjectName: "支付可靠性",
      collaborationRequestTitle: "修复支付回调",
      presentationText: "请修复重复回调问题。",
    }
  });

  const buttons = cardButtons(card);
  assert.equal(card.header.template, "orange");
  assert.equal(card.header.title.content, "发起方会话");
  assert.deepEqual(buttons.map((button) => button.text.content), ["确认发送", "取消"]);
  assert.deepEqual(buttons.map((button) => button.behaviors[0].value), [
    {
      corptie_action: "respond_collaboration_confirmation",
      session_id: "codex:thread-a",
      confirmation_id: "confirmation-a",
      decision: "confirm"
    },
    {
      corptie_action: "respond_collaboration_confirmation",
      session_id: "codex:thread-a",
      confirmation_id: "confirmation-a",
      decision: "reject"
    }
  ]);
});

test("resolved collaboration confirmation cards contain no actions", () => {
  const card = buildCollaborationConfirmationCard({
    sessionId: "codex:thread-a",
    item: {
      collaborationConfirmationId: "confirmation-a",
      collaborationConfirmationStatus: "confirmed",
      collaborationInitiatorSessionId: "session:checkout",
      collaborationInitiatorSessionTitle: "结算会话",
      collaborationTargetProjectId: "work:payments",
      collaborationTargetProjectName: "支付可靠性",
      presentationText: "Please fix it."
    }
  });

  assert.equal(card.header.template, "green");
  assert.equal(cardButtons(card).length, 0);
});

test("inbound collaboration messages use presentation text instead of the trusted event capsule", () => {
  const card = buildCollaborationMessageCard({
    sessionTitle: "Payments",
    item: {
      collaborationInitiatorSessionId: "session:checkout",
      collaborationInitiatorSessionTitle: "Checkout Session",
      collaborationRecipientSessionId: "session:payments",
      collaborationRecipientSessionTitle: "Payments Session",
      collaborationSourceProjectId: "work:checkout",
      collaborationSourceProjectName: "Checkout Reliability",
      collaborationTargetProjectId: "work:payments",
      collaborationTargetProjectName: "Payment Reliability",
      collaborationRequestTitle: "Investigate callback",
      presentationText: "Only the task-scoped request is shown.",
      text: "<peer_content>internal envelope</peer_content>"
    }
  });

  assert.equal(card.header.title.content, "Payments");
  assert.equal(card.header.subtitle.content, "Corptie · 来自 Checkout Session");
  assert.match(card.body.elements.at(-1).content.replaceAll("\\", ""), /Only the task-scoped request is shown/);
  assert.doesNotMatch(card.body.elements.at(-1).content, /peer_content/);
});

test("session list is a Card 2.0 card with direct session callbacks", () => {
  const card = buildSessionListCard({
    botId: "bot-a",
    sessions: [
      { id: "session-current", title: "Current", status: "running", agentName: "Corptie", external: { cwd: "/tmp/current" } },
      { id: "session-free", title: "Free", status: "idle", agentName: "研究员", taskTitle: "调研支付链路", external: { cwd: "/tmp/free" } },
      { id: "session-busy", title: "Busy", status: "idle" }
    ],
    assignments: [
      { botId: "bot-a", sessionId: "session-current" },
      { botId: "bot-b", sessionId: "session-busy" }
    ],
    current: { botId: "bot-a", sessionId: "session-current" }
  });

  assert.equal(card.schema, "2.0");
  const buttons = cardButtons(card);
  const sessionButtons = buttons.filter((button) =>
    button.behaviors?.[0]?.value?.corptie_action === "select_session"
  );
  assert.equal(sessionButtons.length, 3);
  assert.equal(sessionButtons[0].disabled, true);
  assert.equal(sessionButtons[1].disabled, false);
  assert.equal(sessionButtons[1].behaviors[0].value.session_id, "session-free");
  assert.equal(sessionButtons[2].disabled, false);
  assert.ok(buttons.some((button) => button.behaviors?.[0]?.value?.corptie_action === "refresh_sessions"));
  assert.ok(buttons.some((button) => button.behaviors?.[0]?.value?.corptie_action === "detach_session"));
  const content = JSON.stringify(card);
  assert.match(content, /Agent：研究员/);
  assert.match(content, /会话标题：调研支付链路/);
  assert.doesNotMatch(content, /\/tmp\/current|\/tmp\/free/);
});

test("session list resolves Agent and optional Task presentation before rendering", async () => {
  const manager = new FeishuGatewayManager({
    store: {
      listFeishuAssignments: () => [],
      getFeishuAssignmentForBot: () => null
    },
    listSessions: async () => [{
      id: "session-a",
      title: "移动端会话",
      status: "idle",
      agentId: "agent-a",
      workerSessionId: "task-a",
      external: { cwd: "/Users/example/private-project" }
    }],
    describeSession: (session) => ({
      agentName: session.agentId === "agent-a" ? "移动端 Agent" : null,
      taskTitle: session.workerSessionId === "task-a" ? "处理飞书体验" : null
    })
  });

  const card = await manager.buildSessionListCard("bot-a");
  const content = JSON.stringify(card);
  assert.match(content, /移动端会话/);
  assert.match(content, /Agent：移动端 Agent/);
  assert.match(content, /会话标题：处理飞书体验/);
  assert.doesNotMatch(content, /private-project|Users\/example/);
});

test("the Feishu /sessions command requests and displays only unarchived sessions", async () => {
  const listOptions = [];
  const describedSessionIds = [];
  const sentCards = [];
  const manager = new FeishuGatewayManager({
    store: {
      listFeishuAssignments: () => [],
      getFeishuAssignmentForBot: () => null
    },
    listSessions: async (options) => {
      listOptions.push(options);
      return [
        { id: "session-active-a", title: "Active A", status: "idle", archived: false, sessionKind: "worker", workerSessionId: "task-active-a" },
        { id: "session-explicitly-archived", title: "Explicitly Archived", status: "complete", archived: true, sessionKind: "worker", workerSessionId: "task-active-archived" },
        { id: "session-completed-a", title: "Completed A", status: "complete", archived: false, sessionKind: "worker", workerSessionId: "task-completed-a" },
        { id: "session-active-b", title: "Active B", status: "running", sessionKind: "assistantChat" },
        { id: "session-completed-legacy", title: "Completed Legacy", status: "complete", workerSessionId: "task-completed-legacy" },
        { id: "session-active-c", title: "Active C", status: "blocked", archived: false, sessionKind: "worker", workerSessionId: "task-active-c" }
      ];
    },
    describeSession: (session) => {
      describedSessionIds.push(session.id);
      return {
        agentName: `Agent for ${session.title}`,
        workerSessionStatus: session.id.startsWith("session-completed") ? "completed" : "in_progress"
      };
    }
  });
  manager.sendCard = async (_botId, _chatId, card) => sentCards.push(card);

  await manager.handleCommand("bot-a", { id: "binding-a" }, {
    text: "/sessions",
    chatId: "chat-a"
  });
  const card = sentCards[0];
  const text = await manager.sessionListText("bot-a");
  const cardContent = JSON.stringify(card);

  assert.deepEqual(listOptions, [{ archived: false }, { archived: false }]);
  assert.deepEqual(describedSessionIds, [
    "session-active-a", "session-completed-a", "session-active-b", "session-completed-legacy", "session-active-c",
    "session-active-a", "session-completed-a", "session-active-b", "session-completed-legacy", "session-active-c"
  ]);
  assert.deepEqual(
    cardButtons(card)
      .filter((button) => button.behaviors?.[0]?.value?.corptie_action === "select_session")
      .map((button) => button.behaviors[0].value.session_id),
    ["session-active-a", "session-completed-a", "session-active-b", "session-completed-legacy", "session-active-c"]
  );
  assert.match(cardContent, /Active A/);
  assert.match(cardContent, /Active B/);
  assert.match(cardContent, /Active C/);
  assert.doesNotMatch(cardContent, /Explicitly Archived/);
  assert.match(cardContent, /Completed A/);
  assert.match(cardContent, /Completed Legacy/);
  assert.match(text, /Active A/);
  assert.match(text, /Active B/);
  assert.match(text, /Active C/);
  assert.doesNotMatch(text, /Explicitly Archived/);
  assert.match(text, /Completed A/);
  assert.match(text, /Completed Legacy/);
});

test("Feishu session lists preserve the existing empty state when every session is archived", async () => {
  const describedSessionIds = [];
  const manager = new FeishuGatewayManager({
    store: {
      listFeishuAssignments: () => [],
      getFeishuAssignmentForBot: () => null
    },
    listSessions: async () => [
      { id: "session-explicitly-archived", title: "Explicitly Archived", status: "complete", archived: true },
      { id: "session-completed-task", title: "Completed Task", status: "complete", archived: true, sessionKind: "worker", workerSessionId: "task-done" }
    ],
    describeSession: (session) => {
      describedSessionIds.push(session.id);
      return { workerSessionStatus: "done" };
    }
  });

  const card = await manager.buildSessionListCard("bot-a");
  const text = await manager.sessionListText("bot-a");
  const cardContent = JSON.stringify(card);

  assert.equal(cardButtons(card).some((button) =>
    button.behaviors?.[0]?.value?.corptie_action === "select_session"
  ), false);
  assert.match(cardContent, /暂时没有可用会话/);
  assert.doesNotMatch(cardContent, /Explicitly Archived|Completed Task/);
  assert.equal(text, "这台电脑上暂时没有可用会话。");
  assert.deepEqual(describedSessionIds, []);
});

test("session card paginates long lists", () => {
  const sessions = Array.from({ length: 7 }, (_, index) => ({
    id: `session-${index}`,
    title: `Session ${index}`,
    status: "idle"
  }));
  const card = buildSessionListCard({
    botId: "bot-a",
    sessions,
    page: 1,
    pageSize: 5
  });
  const buttons = cardButtons(card);
  const sessionButtons = buttons.filter((button) =>
    button.behaviors?.[0]?.value?.corptie_action === "select_session"
  );
  assert.deepEqual(sessionButtons.map((button) => button.behaviors[0].value.session_id), ["session-5", "session-6"]);
  assert.ok(buttons.some((button) =>
    button.behaviors?.[0]?.value?.corptie_action === "sessions_page" && button.behaviors[0].value.page === 0
  ));
});

test("ordinary bot output uses the connected session as its card title", () => {
  const card = buildMessageCard("**结果**\n\n任务已完成", {
    sessionTitle: "修复聊天滚动逻辑",
    sessionStatus: "running"
  });
  assert.equal(card.schema, "2.0");
  assert.equal(card.header.template, "blue");
  assert.equal(card.header.title.content, "修复聊天滚动逻辑");
  assert.equal(card.header.subtitle.content, "Corptie · 正在处理");
  assert.equal(card.body.elements[0].tag, "markdown");
  assert.equal(card.body.elements[0].content, "**结果**\n\n任务已完成");
  assert.equal(card.config.summary.content, "结果 任务已完成");
});

test("session card exposes the new-session workflow", () => {
  const card = buildSessionListCard({ botId: "bot-a", sessions: [] });
  assert.ok(cardButtons(card).some((button) =>
    button.behaviors?.[0]?.value?.corptie_action === "start_create_session"
  ));
});

test("workspace and agent cards carry opaque workspace ids instead of local paths", () => {
  const workspace = {
    id: "ws_opaque",
    name: "corptie",
    path: "/Users/example/repositories/corptie"
  };
  const workspaceCard = buildWorkspacePickerCard({ workspaces: [workspace] });
  const workspaceAction = cardButtons(workspaceCard).find((button) =>
    button.behaviors?.[0]?.value?.corptie_action === "select_workspace"
  )?.behaviors[0].value;
  assert.equal(workspaceAction.workspace_id, "ws_opaque");
  assert.equal(Object.hasOwn(workspaceAction, "path"), false);

  const agentCard = buildAgentPickerCard({ workspace });
  const agentActions = cardButtons(agentCard)
    .map((button) => button.behaviors?.[0]?.value)
    .filter((value) => value?.corptie_action === "select_create_agent");
  assert.deepEqual(agentActions.map((value) => value.agent), ["codex", "claude"]);
  assert.ok(agentActions.every((value) => value.workspace_id === "ws_opaque" && !Object.hasOwn(value, "path")));

  const confirmation = buildCreateConfirmationCard({ workspace, agent: "codex", replacesCurrentSession: true });
  const createAction = cardButtons(confirmation).find((button) =>
    button.behaviors?.[0]?.value?.corptie_action === "confirm_create_session"
  )?.behaviors[0].value;
  assert.deepEqual(createAction, {
    corptie_action: "confirm_create_session",
    workspace_id: "ws_opaque",
    agent: "codex"
  });
  assert.equal(Object.hasOwn(createAction, "path"), false);
});
