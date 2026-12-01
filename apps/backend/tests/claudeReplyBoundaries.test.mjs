import { projectAcpUpdate } from "../src/adapters/acpTimeline.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ClaudeAgentManager } from "../src/adapters/claudeAgentManager.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ProviderEventProjector } from "../src/application/providerEventProjector.mjs";
import { mapClaudeProviderEvent, mapClaudeTurnSettled } from "../src/application/providerEventEnvelope.mjs";

test("multi-message Claude Turn preserves distinct text, tools and final answer in SQLite", async () => {
  const dir = await mkdtemp(join(tmpdir(), "claude-replies-"));
  const store = new CorptieStore({ dbPath: join(dir, "db.sqlite"), configPath: join(dir, "config.json") });
  try {
    await store.initialize();
    store.upsertSession({ id: "pty:reply", provider: "claude-sdk", title: "Replies", status: "running", sessionKind: "assistantChat" });
    const binding = { sessionId: "pty:reply", bindingId: "binding:reply", providerId: "claude-sdk",
      providerSessionId: "reply", logicalSessionId: "logical:reply", routingVersion: 1, isCurrentRoute: true };
    const projector = new ProviderEventProjector({ store });
    let sequence = 0;
    const project = event => projector.project({ binding, event: { ...event, providerSequence: ++sequence } });
    const manager = new ClaudeAgentManager({
      onProviderEvent: event => project(mapClaudeProviderEvent({ event, binding, receivedAt: new Date().toISOString() })),
      onTurnSettled: event => project(mapClaudeTurnSettled({ event, binding, receivedAt: new Date().toISOString() }))
    });
    manager.start({ id: "reply" });
    const session = manager.get("reply");
    session.currentTurnId = "turn:reply"; session.turnState = "running"; session.status = "running";
    const emit = update => projectAcpUpdate(manager, session, update);
    const text = (value, messageId) => emit({ sessionUpdate: "agent_message_chunk", messageId,
      content: { type: "text", text: value } });
    text("The first progress update", "one");
    emit({ sessionUpdate: "tool_call", toolCallId: "tool:one", title: "Bash", kind: "execute", status: "completed" });
    text("The second progress update", "two");
    text("The complete formal answer, not just The", "three");
    assert.ok(session.items.filter(i => i.type === "agentMessage").every(i => i.presentationRole === "commentary"));
    manager.settleClaudeResult(session, { turnId: session.currentTurnId, succeeded: true });
    await new Promise(resolve => setImmediate(resolve));
    const messages = store.getItems("pty:reply", 100).filter(i => i.type === "agentMessage");
    assert.equal(new Set(messages.map(i => i.id)).size, 3);
    assert.deepEqual(messages.map(i => i.text), ["The first progress update", "The second progress update", "The complete formal answer, not just The"]);
    assert.deepEqual(messages.map(i => i.presentationRole), ["commentary", "commentary", "final_answer"]);
  } finally { await store.close(); await rm(dir, { recursive: true, force: true }); }
});

test("ACP text followed by a tool stays commentary when the turn settles", () => {
  const manager = new ClaudeAgentManager(); manager.start({ id: "continuation" });
  const session = manager.get("continuation"); session.currentTurnId = "turn:one"; session.turnState = "running";
  projectAcpUpdate(manager, session, { sessionUpdate: "agent_message_chunk", messageId: "one", content: { type: "text", text: "Inspecting" } });
  projectAcpUpdate(manager, session, { sessionUpdate: "tool_call", toolCallId: "read", title: "Read", status: "completed" });
  manager.settleClaudeResult(session, { turnId: session.currentTurnId, succeeded: true });
  assert.equal(session.items.find(i => i.type === "agentMessage").presentationRole, "commentary");
});
