import test from "node:test";
import assert from "node:assert/strict";
import { finalizeClaudeTurnItems } from "../src/adapters/claudeMessageProjection.mjs";

test("turn finalization only promotes the final non-continuation agent message", () => {
  const session = { items: [
    { id: "a", turnId: "turn", type: "agentMessage" },
    { id: "tool", turnId: "turn", type: "commandExecution" },
    { id: "b", turnId: "turn", type: "agentMessage" },
    { id: "other", turnId: "other", type: "agentMessage", turnStatus: "inProgress" }
  ] };
  finalizeClaudeTurnItems(session, "turn", "completed");
  assert.equal(session.items[0].presentationRole, "commentary");
  assert.equal(session.items[2].presentationRole, "final_answer");
  assert.equal(session.items[3].turnStatus, "inProgress");
  session.items.push({ id: "last-tool", turnId: "turn", type: "commandExecution" });
  finalizeClaudeTurnItems(session, "turn", "completed");
  assert.equal(session.items[2].presentationRole, "commentary");
});
