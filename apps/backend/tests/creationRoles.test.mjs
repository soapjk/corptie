import assert from "node:assert/strict";
import test from "node:test";
import { creationRoles, requireAvailableRole } from "../src/application/creationRoles.mjs";
import { workspaceRolePage } from "../src/application/clientDeviceGateway.mjs";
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

test("workspace role directory does not grant control or role settings access", () => {
  const page = workspaceRolePage({ items: [{ id: "a", name: "BOT", description: "private", prompt: "private" }] });
  assert.doesNotMatch(JSON.stringify(page), /private/);
  assert.equal(workspacePath("GET", "/client/v1/control/agents?limit=50"), true);
  assert.equal(workspacePath("POST", "/client/v1/control/agents"), false);
  assert.equal(workspacePath("GET", "/client/v1/settings/roles"), false);
  assert.equal(workspacePath("GET", "/client/v1/control/skills"), false);
});

test("creation catalog shares only approved avatar references, never private file names",async()=>{
  const reference="corptie-role-avatar://v1/pixel-robot";
  const {agents}=await creationRoles({listAgents:()=>[
    {...rows[0],avatarPath:reference},{...rows[1],avatarPath:"/PRIVATE/portrait.png"}
  ]});
  assert.equal(agents[0].avatarReference,reference);
  assert.equal(agents[1].avatarReference,undefined);
  assert.doesNotMatch(JSON.stringify(agents),/PRIVATE/);
});
