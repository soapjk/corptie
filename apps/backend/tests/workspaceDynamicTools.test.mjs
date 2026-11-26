import assert from "node:assert/strict";
import test from "node:test";
import { TASK_WORKSPACE_INSTRUCTIONS } from "../src/application/projectSessionContext.mjs";
import {
  isWorkspaceDynamicTool,
  workspaceDynamicTools
} from "../src/runtime/workspaceDynamicTools.mjs";

test("workspace tools are eager host-owned operations with bounded schemas", () => {
  assert.deepEqual(
    workspaceDynamicTools.map((tool) => tool.name),
    ["corptie_list_workspaces", "corptie_create_worktree", "corptie_switch_workspace"]
  );
  assert.ok(workspaceDynamicTools.every((tool) => tool.deferLoading === false));
  assert.ok(workspaceDynamicTools.every((tool) => tool.inputSchema.additionalProperties === false));
  assert.equal(
    workspaceDynamicTools[1].inputSchema.properties.target_path.description.includes("Absolute"),
    true
  );
  assert.equal(
    workspaceDynamicTools[2].inputSchema.properties.target_worktree_id.description.includes("Opaque"),
    true
  );
});

test("workspace tool detection does not capture collaboration tools", () => {
  assert.equal(isWorkspaceDynamicTool("corptie_create_worktree"), true);
  assert.equal(isWorkspaceDynamicTool("corptie_switch_workspace"), true);
  assert.equal(isWorkspaceDynamicTool("corptie_list_workspaces"), true);
  assert.equal(isWorkspaceDynamicTool("corptie_collaboration_request"), false);
});

test("mutating workspace tools require an explicit direct-user request", () => {
  const create = workspaceDynamicTools.find((definition) => definition.name === "corptie_create_worktree");
  const switchWorkspace = workspaceDynamicTools.find((definition) => definition.name === "corptie_switch_workspace");
  assert.match(create.description, /only when the direct user explicitly requests/u);
  assert.match(create.description, /ordinary development work is not authorization/u);
  assert.match(switchWorkspace.description, /only when the direct user explicitly requests/u);
});

test("Session runtime instructions default to the programmatically bound Workspace", () => {
  assert.match(TASK_WORKSPACE_INSTRUCTIONS, /Stay in it; manually create or switch Worktrees only when the direct user explicitly requests it/u);
  assert.match(TASK_WORKSPACE_INSTRUCTIONS, /Scoped child Task tools may automatically allocate child Worktrees during autonomous decomposition, without a separate user creation request/u);
  assert.match(TASK_WORKSPACE_INSTRUCTIONS, /This does not authorize manual Worktree changes/u);
  assert.match(TASK_WORKSPACE_INSTRUCTIONS, /shell cd or command workdir never changes the logical Workspace/u);
});
