import test from "node:test";
import assert from "node:assert/strict";
import { agentFromRow } from "../src/collaboration/collaborationRecordProjection.mjs";

function store() {
  return {
    getLogicalSession: (id) => id === "logical" ? { logicalSessionId: id, legacySessionId: "provider-session", sessionName: "Current title" } : null,
    getLogicalSessionByLegacySessionId: () => null,
    getSession: (id) => id === "provider-session" ? { id, title: "Provider title", projectId: "project", workerSessionId: "logical" } : null,
    listProjects: () => [{ id: "project", contributorAgentIds: ["agent"] }],
    getProject: () => null,
    getWorkerSession: () => null
  };
}

test("Agent projection keeps selected logical Session separate from provider identity", () => {
  const value = agentFromRow({ agent_id: "agent", current_session_id: "provider-session", capabilities_json: "[]" }, store(), "logical");
  assert.equal(value.sessionId, "logical");
  assert.equal(value.providerSessionId, "provider-session");
  assert.equal(value.sessionName, "Current title");
  assert.equal(value.currentWorkerSessionId, "logical");
  assert.deepEqual(value.projectIds, ["project"]);
});
