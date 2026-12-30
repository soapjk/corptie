import test from "node:test";
import assert from "node:assert/strict";
import { projectAcpUpdate } from "../src/adapters/acpTimeline.mjs";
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

test("Claude retains structured checklist identity across sparse ACP events",()=>{
  const {writer,session,events}=fixture();
  const manager={...writer,emitProviderEvent:(_,event)=>events.push(event)};
  projectAcpUpdate(manager,session,{sessionUpdate:"tool_call",kind:"execute",toolCallId:"op",status:"in_progress",
    title:"mcp__ctc_362a7dd62ffb__corptie_tool_call",rawInput:{tool:"corptie_execution_checklist_manage",arguments:{action:"get"}}});
  projectAcpUpdate(manager,session,{sessionUpdate:"tool_call_update",toolCallId:"op",status:"completed",
    rawOutput:{checklist:{completedCount:1},totalSteps:3}});
  const tool=JSON.parse(events.at(-1).item.rawMetadataJSON).toolExecution;
  assert.deepEqual(tool.checklist,{action:"get",completedCount:1,totalSteps:3});
});
