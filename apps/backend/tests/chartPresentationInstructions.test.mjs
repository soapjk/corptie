import assert from "node:assert/strict";
import test from "node:test";
import { CHART_PRESENTATION_INSTRUCTIONS } from "../src/application/chartPresentationInstructions.mjs";
import { collaborationRuntimeInstructions } from "../src/application/collaborationRuntimeInstructions.mjs";

test("optional chart syntax is provider-neutral and bounded", () => {
  assert.match(CHART_PRESENTATION_INSTRUCTIONS, /optional/);
  assert.match(CHART_PRESENTATION_INSTRUCTIONS, /do not.*invent data/i);
  assert.match(CHART_PRESENTATION_INSTRUCTIONS, /```corptie-chart/);
  for (const type of ["bar", "pie", "line"]) {
    assert.match(CHART_PRESENTATION_INSTRUCTIONS, new RegExp(type));
  }
  assert.match(CHART_PRESENTATION_INSTRUCTIONS, /4 charts/);
  assert.match(CHART_PRESENTATION_INSTRUCTIONS, /100 points/);
  assert.match(CHART_PRESENTATION_INSTRUCTIONS, /32 KiB/);
  assert.match(CHART_PRESENTATION_INSTRUCTIONS, /unique category labels/);
  assert.doesNotMatch(CHART_PRESENTATION_INSTRUCTIONS, /Codex|Claude/);
});

test("chart syntax is included once for Worker, Project Chat, and Chat sessions", () => {
  for (const sessionKind of ["worker", "projectChat", "assistantChat"]) {
    const instructions = collaborationRuntimeInstructions("agent:test", { sessionKind });
    assert.equal(instructions.split("```corptie-chart").length - 1, 1);
    assert.match(instructions, /Your Corptie Role configuration resource is agent:test/);
    assert.match(instructions, /do not.*invent data/i);
    assert.match(instructions, /load the built-in Skill corptie-collaboration through corptie_skill_search/);
    assert.match(instructions, /Session is the only executor/);
    assert.equal(instructions.split("corptie_interaction_describe").length - 1, 1);
    assert.match(instructions, /Generated documents in every format/);
    assert.match(instructions, /Git-ignored \.corptie\/artifacts\//);
    if (sessionKind === "worker") {
      // Worker binding is injected by buildProjectSessionContext per Turn, not
      // duplicated in this provider-neutral presentation contract.
      assert.doesNotMatch(instructions, /Task Worktree/);
    } else {
      assert.doesNotMatch(instructions, /programmatically binds the Task Worktree/);
      assert.match(instructions, /direct user's requested work takes priority/);
    }
  }
});
