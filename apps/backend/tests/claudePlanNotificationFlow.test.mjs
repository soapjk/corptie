import test from "node:test";
import assert from "node:assert/strict";
import { ClaudeAgentManager } from "../src/adapters/claudeAgentManager.mjs";
import { projectAcpUpdate } from "../src/adapters/acpTimeline.mjs";

test("ACP plan updates and tool results publish without SDK message translation", async () => {
  const events = [];
  const manager = new ClaudeAgentManager({ onProviderEvent: event => events.push(event) });
  manager.start({ id: "one" });
  const session = manager.get("one"); session.turnState = "running"; session.currentTurnId = "turn";
  projectAcpUpdate(manager, session, { sessionUpdate: "plan", entries: [
    { content: "Inspect", status: "completed", priority: "medium" },
    { content: "Implement", status: "in_progress", priority: "medium" }
  ] });
  projectAcpUpdate(manager, session, { sessionUpdate: "tool_call", toolCallId: "read", title: "Read", status: "in_progress" });
  projectAcpUpdate(manager, session, { sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed",
    content: [{ type: "content", content: { type: "text", text: "result" } }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events.find(event => event.type === "plan.updated").plan.steps,
    [{ text: "Inspect", status: "completed" }, { text: "Implement", status: "inProgress" }]);
  assert.equal(session.items.length, 1);
  assert.equal(session.items[0].text, "result");
  assert.equal(events.at(-1).type, "tool.completed");
});

test("disabled ACP plans stay disabled while notices remain diagnostics", () => {
  const events = [];
  const manager = new ClaudeAgentManager({ structuredPlanEvents: false, onProviderEvent: event => events.push(event) });
  manager.start({ id: "disabled" });
  const session = manager.get("disabled");
  session.turnState = "running"; session.currentTurnId = "turn";
  projectAcpUpdate(manager, session, { sessionUpdate: "plan", entries: [] });
  projectAcpUpdate(manager, session, { sessionUpdate: "notice", severity: "warning",
    title: "Connection retry", description: "Trying again" });
  assert.equal(events.some(event => event.type === "plan.updated"), false);
  assert.equal(session.items.length, 1);
  assert.equal(session.items[0].type, "warning");
  assert.match(session.items[0].text, /Connection retry/);
});

test("late ACP completion updates the original tool without splitting the current assistant message", async () => {
  const events = [];
  const manager = new ClaudeAgentManager({ onProviderEvent: event => events.push(event) });
  manager.start({ id: "late" });
  const session = manager.get("late");
  session.turnState = "running";
  session.currentTurnId = "first";
  projectAcpUpdate(manager, session, { sessionUpdate: "tool_call", toolCallId: "search", title: "Search" });
  session.currentTurnId = "second";
  session.streamingAssistant = { id: "commentary" };
  projectAcpUpdate(manager, session, { sessionUpdate: "tool_call_update", toolCallId: "search", status: "completed" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.at(-1).turnId, "first");
  assert.equal(session.items.length, 1);
  assert.equal(session.items[0].status, "completed");
  assert.equal(session.streamingAssistant.id, "commentary");
});
