import assert from "node:assert/strict";
import test from "node:test";
import { creationRoles, requireAvailableRole } from "../src/application/creationRoles.mjs";
import { workspacePath } from "../src/application/hostWorkspaceRelay.mjs";

const rows = ["fitness", "writer", "developer", "offline"].map(agentId => ({
  agentId, name: "Same name", status: agentId === "offline" ? "disabled" : "available", systemPrompt: "private"
}));
const store = { listAgents: () => rows, getAgent: id => rows.find(row => row.agentId === id) };

test("host choices expose available Role IDs and names and never guess among multiple Roles", async () => {
  const options = await creationRoles(store);
  assert.deepEqual(options.agents.map(item => item.id), ["fitness", "writer", "developer"]);
  assert.doesNotMatch(JSON.stringify(options), /private/);
  assert.deepEqual(await creationRoles({ listAgents: () => [] }), { agents: [], defaultRoleId: null });
  assert.equal((await creationRoles(store)).defaultRoleId, null);
  assert.equal((await creationRoles(store, "writer")).defaultRoleId, "writer");
  assert.equal((await creationRoles(store, "offline")).defaultRoleId, null);
  assert.equal((await creationRoles(store, "gone")).defaultRoleId, null);
  assert.equal((await creationRoles({ listAgents: () => rows.slice(0, 1) }, "gone")).defaultRoleId, "fitness");
  assert.equal((await creationRoles({listAgents: () => rows.slice(0, 1)})).defaultRoleId, "fitness");
  await assert.rejects(requireAvailableRole(store, "offline"), { code: "AGENT_NOT_ASSIGNABLE" });
  await assert.rejects(requireAvailableRole(store, "gone"), { code: "AGENT_NOT_FOUND" });
});

test("trusted routes expose role settings through the same explicit operations", () => {
  assert.equal(workspacePath("GET", "/client/v1/settings/roles/a"), true);
  assert.equal(workspacePath("POST", "/client/v1/settings/roles"), true);
  assert.equal(workspacePath("GET", "/client/v1/control/agents?limit=50"), true);
  assert.equal(workspacePath("POST", "/client/v1/control/agents"), false);
  assert.equal(workspacePath("GET", "/client/v1/settings/roles"), false);
  assert.equal(workspacePath("GET", "/client/v1/control/skills"), true);
});
