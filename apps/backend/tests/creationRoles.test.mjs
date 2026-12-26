import assert from "node:assert/strict";
import test from "node:test";
import { creationRoles, requireAvailableRole } from "../src/application/creationRoles.mjs";
import { workspaceRolePage } from "../src/application/clientDeviceGateway.mjs";
import { workspacePath } from "../src/application/hostWorkspaceRelay.mjs";

const rows = ["fitness", "writer", "developer", "offline"].map(agentId => ({
  agentId, name: "Same name", status: agentId === "offline" ? "disabled" : "available", systemPrompt: "private"
}));
const store = { listAgents: () => rows, getAgent: id => rows.find(row => row.agentId === id) };

test("project defaults never use a host-wide role, the old chat or display order", async () => {
  const project = { primaryAgentId: "developer", contributorAgentIds: ["writer", "developer", "offline"] };
  for (const owner of [true, false]) {
    const options = await creationRoles(store, project, owner);
    assert.equal(options.defaultRoleId, "developer");
    assert.equal(options.agents.some(item => item.id === "fitness"), owner);
    assert.equal(options.agents.some(item => item.id === "offline"), false);
    assert.doesNotMatch(JSON.stringify(options), /private/);
  }
  project.primaryAgentId = "offline";
  assert.equal((await creationRoles(store, project)).defaultRoleId, null);
  project.contributorAgentIds = ["offline", "developer"];
  assert.equal((await creationRoles(store, project, true)).defaultRoleId, "developer");
  project.contributorAgentIds = ["offline"];
  assert.equal((await creationRoles(store, project, true)).defaultRoleId, null);
  assert.equal((await creationRoles(store)).defaultRoleId, null);
  assert.equal((await creationRoles({listAgents: () => rows.slice(0, 1)})).defaultRoleId, "fitness");
  await assert.rejects(requireAvailableRole(store, "offline"), { code: "AGENT_NOT_ASSIGNABLE" });
  await assert.rejects(requireAvailableRole(store, "gone"), { code: "AGENT_NOT_FOUND" });
});

test("workspace role directory does not grant control or role settings access", () => {
  const page = workspaceRolePage({ items: [{ id: "a", name: "BOT", description: "private", prompt: "private" }] });
  assert.doesNotMatch(JSON.stringify(page), /private/);
  assert.equal(workspacePath("GET", "/client/v1/control/agents?limit=50"), true);
  assert.equal(workspacePath("POST", "/client/v1/control/agents"), false);
  assert.equal(workspacePath("GET", "/client/v1/settings/roles"), false);
  assert.equal(workspacePath("GET", "/client/v1/control/skills"), false);
});
