import test from "node:test";
import assert from "node:assert/strict";
import { createClaudeTimelineWriter } from "../src/adapters/claudeTimelineWriter.mjs";

function fixture(maxItems = 20) {
  const events = [];
  const session = { id: "session", currentTurnId: "turn", status: "running",
    nextItemSeq: 1, items: [], pendingToolCalls: new Map() };
  const writer = createClaudeTimelineWriter({
    maxItems: () => maxItems,
    emitProviderEvent: (_session, event) => events.push(event)
  });
  return { writer, session, events };
}

test("retention trims old items without reusing sequence identifiers", () => {
  const { writer, session, events } = fixture(2);
  for (let index = 0; index < 3; index++) {
    writer.appendItem(session, { type: "agentMessage", title: "Claude", text: String(index) });
  }
  assert.deepEqual(session.items.map((item) => item.id), ["session:2", "session:3"]);
  assert.equal(session.nextItemSeq, 4);
  assert.equal(events.length, 3);
  assert.equal(events[2].type, "assistant.message.delta");
});
