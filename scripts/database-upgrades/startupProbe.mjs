import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parentPort, workerData } from "node:worker_threads";

const { backend, paths } = workerData;
const fromBackend = file => import(pathToFileURL(join(backend, "src", file)));
const { CorptieStore } = await fromBackend("store/corptieStore.mjs");
const { projectSessionStartupDomainHandlers } = await fromBackend("store/projectSessionStartupDomain.mjs");

// Exercise the actual database command, stopping before any provider call or
// Git worktree creation. Do not rerun migrations to hide a broken first open.
const store = new CorptieStore({ ...paths, manageProcessEnvironment: false });
await store.initialize({ performMigrations: false, initializeRuntimeIndexes: false });
try {
  const now = new Date().toISOString();
  const agent = store.createAgent({ id: "agent:probe", name: "Probe", role: "independentContributor" });
  store.createWorkspace({
    workspaceId: "workspace:probe", rootPath: paths.dataRoot, kind: "linkedLocal", ownership: "userManaged"
  });
  store.db.run(`INSERT INTO git_repositories(repository_id, workspace_id, common_git_dir, discovered_at, last_validated_at)
    VALUES('repository:probe', 'workspace:probe', ?, ?, ?)`, [join(paths.dataRoot, ".git"), now, now]);
  const project = store.createProject({
    name: "Upgrade_check", workspaceId: "workspace:probe", contributorAgentIds: [agent.agentId]
  });
  const allocate = command => projectSessionStartupDomainHandlers.allocateProjectSessionStartup(
    store, { now, leaseOwner: "upgrade-probe" }, command
  );
  for (const tier of [null, "priority"]) {
    const key = tier ?? "omitted";
    const worker = store.createWorkerSession({
      projectId: project.id, title: key, mainAgentId: agent.agentId
    });
    assert.match(worker.id, /^session:/);
    assert.equal(worker.legacy_session_id, null);
    const command = {
      workerSessionId: worker.id, assigneeAgentId: agent.agentId, sourceSessionId: "user:local-macos",
      providerId: "codex-app-server", idempotencyKey: key, ...(tier && { serviceTier: tier })
    };
    const first = allocate(command);
    assert.equal(first.worker_session_id, worker.id);
    assert.equal(Object.hasOwn(first, "task_id"), false);
    assert.equal(first.requested_service_tier, tier, `requested_service_tier for ${key}`);
    assert.equal(first.reserved_session_id, worker.id);
    const retry = allocate(command);
    assert.equal(retry.startup_operation_id, first.startup_operation_id);
    assert.equal(retry.reserved_session_id, first.reserved_session_id);
    assert.deepEqual(store.db.all(`SELECT startup_operation_id, worker_session_id, reserved_session_id
      FROM project_session_startup_operations WHERE worker_session_id=?`, [worker.id]),
      [{ startup_operation_id: first.startup_operation_id, worker_session_id: worker.id, reserved_session_id: worker.id }]);
  }
} finally {
  await store.close();
}
parentPort.postMessage({ ok: true });
