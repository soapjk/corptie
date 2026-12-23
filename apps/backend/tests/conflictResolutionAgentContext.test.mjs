import assert from "node:assert/strict";
import test from "node:test";
import {projectWorkspaceDataHandlers} from "../src/store/projectWorkspaceDataCommands.mjs";
const resolveConflictResolutionAgentContext=(item,store)=>projectWorkspaceDataHandlers.readConflictResolutionAgentContext(store,[item]);

function fixture({ associations = [], logicalSessions = [] } = {}) {
  const tasks = new Map([
    ["session:active", { id: "session:active", active_workspace_id: "worktree:integration", project_id: "work:one", role_id: "agent:one" }],
    ["session:completed", { id: "session:completed", project_id: "work:one", role_id: "agent:one" }]
  ]);
  return {
    item: { worktreeId: "worktree:integration", associations },
    store: {
      listLogicalSessionsByWorkspaceId: () => logicalSessions,
      getSession: (id) => id === "session:completed" ? { workerSessionId: "session:completed" } : null,
      getWorkerSession: (id) => tasks.get(id) ?? null,
      getWorkerSessionDeliveryBinding: id => id === "session:completed" ? {worktree_id:"worktree:integration"} : null,
      getProject: (id) => id === "work:one" ? { id } : null,
      getAgent: (id) => id === "agent:one" ? { agentId: id, role: "independentContributor" } : null
    }
  };
}

test("conflict Agent context uses the current Task association first", () => {
  const { item, store } = fixture({ associations: [{ workerSessionId: "session:active" }] });
  assert.equal(resolveConflictResolutionAgentContext(item, store)?.sourceWorkerSession.id, "session:active");
});

test("conflict Agent context recovers a completed Task from the Worktree Session route", () => {
  const { item, store } = fixture({
    logicalSessions: [{ legacySessionId: "session:completed" }]
  });
  assert.equal(resolveConflictResolutionAgentContext(item, store)?.sourceWorkerSession.id, "session:completed");
});

test("a stale association cannot authorize a different conflict Worktree", () => {
  const {item,store}=fixture({associations:[{workerSessionId:"session:active"}],logicalSessions:[{legacySessionId:"session:completed"}]});
  assert.equal(resolveConflictResolutionAgentContext({...item,worktreeId:"different"},store),null);
  assert.equal(resolveConflictResolutionAgentContext({...item,projectId:"other"},store),null);
});
