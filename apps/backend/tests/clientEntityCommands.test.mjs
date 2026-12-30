import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ClientSessionAPI } from "./helpers/clientSessionTestAPI.mjs";

const workerSessions = { deviceId: "device:test" };
const projects = workerSessions;

test("local directory diagnosis is path-free and repair is an exact-Project idempotent command", async () => {
  const f = await fixture();
  try {
    const calls = [];
    const api = f.make({ entityCommands: {
      inspectProjectLocalState: async id => ({ state: "missing", scope: "projectShared", root: "/private/host/path", message: "private" }),
      repairProjectLocalState: async id => { calls.push(id); return { state: "ready" }; }
    } });
    assert.equal((await api.projectManagement(projects, "work:test")).actions.repairLocalState.available, true);
    assert.deepEqual(await api.projectLocalState(projects, "work:test"), {
      schemaVersion: 1, state: "missing", scope: "projectShared", gitStatus: null, code: null
    });
    const input = { requestId: "repair_local_0001" };
    const result = await api.projectCommand(projects, "work:test", "repair-local-state", input);
    assert.equal(result.status, "completed");
    assert.equal(result.entityResult.state, "ready");
    assert.equal(result.kind, "project_repair-local-state");
    await api.projectCommand(projects, "work:test", "repair-local-state", input);
    assert.deepEqual(calls, ["work:test"]);
    await assert.rejects(async () => api.projectCommand(projects, "work:test", "repair-local-state", {
      requestId: "repair_local_0002", path: "/other/project"
    }), { code: "INVALID_PROJECT_COMMAND" });
    await assert.rejects(api.projectLocalState(projects, "work:missing"), { code: "PROJECT_NOT_FOUND" });
  } finally { await f.close(); }
});

const deletionSelection = workerSessionId => ({workerSessionId, projectId:"work:test", sessionIds:[workerSessionId],
  childIds:[],jobIds:[],artifactIds:["artifact:a"]});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "corptie-device-entity-"));
  const store = new CorptieStore({ dbPath: join(dir, "db.sqlite"), configPath: join(dir, "config.json") });
  await store.initialize();
  const agent = store.createAgent({ id: "agent:test", name: "Test" });
  store.createAgent({ id: "agent:outside", name: "Outside" });
  store.createProject({ id: "work:test", name: "Project" });
  const task = store.createWorkerSession({ id: "session:task", projectId: "work:test", title: "Worker", mainAgentId: "agent:test" });
  store.createSession({ id: "session:task", sessionKind: "worker", title: "Worker", projectId: "work:test", workerSessionId: task.id, agentId: "agent:test", status: "complete" });
  const calls = [];
  const entityCommands = {
    createProject: async input => { calls.push(["createProject", input]); return store.createProject(input); },
    updateWorkerSession: async (id, patch) => { calls.push(["updateWorkerSession", id, patch]); return store.updateWorkerSession(id, patch); },
    setWorkerSessionArchived: async (id, archived) => { calls.push(["setWorkerSessionArchived", id, archived]); return store.setWorkerSessionArchived(id, archived); },
    restartWorkerSession: async (id, context) => { calls.push(["restartWorkerSession", id, context]); return { status: "restarted", secret: "PRIVATE" }; },
    inspectWorkerSessionDeletion: async (id, actor) => {
      calls.push(["inspectWorkerSessionDeletion", id, actor]);
      return { workerSessionId: id, status: "risky", retryable: true, associatedSessionCount: 1,
        selection:deletionSelection(id),sharedWorktree:false,preservedArtifactCount:0,
        artifacts: [{ artifactId: "artifact:a", title: "Plan", visibility: "PRIVATE" }],
        inspection: { secret: "PRIVATE" },
        worktree: { worktreeId: "wt", path: "/Volumes/PRIVATE/worktree", branchName: "task/abc", isMain: false, dirty: true, mergedIntoMain: false, aheadOfMain: 2 },
        risks: [{ code: "DIRTY_WORKTREE", message: "uncommitted changes", files: ["a.swift", "/Volumes/PRIVATE/b.swift"], commitCount: 2 }],
        blockers: [] };
    },
    deleteWorkerSession: async (id, input, actor) => { calls.push(["deleteWorkerSession", id, input, actor]); return { accepted: true, operation: { operationId: "op:1", state: "queued", path: "PRIVATE" } }; },
    updateProject: async (id, patch) => { calls.push(["updateProject", id, patch]); return store.updateProject(id, patch); },
    deleteProject: async id => { calls.push(["deleteProject", id]); return store.deleteProject(id); }
};
  let restart = { available: true, reason: null };
  const make = (options = {}) => new ClientSessionAPI({ store, actions: () => ({ restart }), entityCommands, ...options });
  return { store, task, make, calls, setRestart: value => { restart = value; },
    close: async () => { await store.close(); await rm(dir, { recursive: true, force: true }); } };
}

test("trusted connections share automation management and keep independent command receipts",async t=>{
  const f=await fixture();
  t.after(f.close);
  const calls=[];
  const api=f.make({ entityCommands: { updateProject:async (...args)=>{calls.push(args);return f.store.getProject(args[0]);} } });
  const settings={autoCleanupSessions:true,autoAdvanceSessions:false,revision:0};
  const request={requestId:"settings_request_1",sessionAutomation:settings};
  const peers = [
    { deviceId: "ssh:peer", sshWorkspace: true },
    { deviceId: "cloud:peer", pairedDevice: true, cloudWorkspace: true },
    { deviceId: "lan:peer", pairedDevice: true }
  ];
  for (const denied of [...peers.map(peer => ({ ...peer, resourceWritesAllowed: false })), {deviceId:"cloud-relay-connector"}]) {
    assert.equal((await api.projectManagement(denied,"work:test")).actions.manageAutomation.available,false);
    await assert.rejects(api.projectCommand(denied,"work:test","update",request),{code:"HOST_OPERATION_UNAVAILABLE"});
  }
  for(const invalid of [null,{}, {...settings,extra:true},{...settings,autoCleanupSessions:"true"},{...settings,revision:-1}])
    await assert.rejects(api.projectCommand(projects,"work:test","update",{...request,sessionAutomation:invalid}),{code:"INVALID_SESSION_AUTOMATION"});
  for (const peer of peers) {
    assert.equal((await api.projectManagement(peer, "work:test")).actions.manageAutomation.available, true);
    await api.projectCommand(peer, "work:test", "update", request);
    await api.projectCommand(peer, "work:test", "update", request);
    await assert.rejects(api.projectCommand(peer, "work:test", "update", {
      ...request, sessionAutomation: { ...settings, autoAdvanceSessions: true }
    }), { code: "IDEMPOTENCY_CONFLICT" });
  }
  assert.deepEqual(calls, peers.map(() => ["work:test", {}, settings]));
});

test("Project creation shares services, rejects retired fields and returns replay-safe receipts", async () => {
  const f = await fixture();
  try {
    const api = f.make();
    assert.equal("agents" in await api.projectCreationOptions(), false);
    const input = { requestId: "create-work-001", name: "NewProject", description: "Scope" };
    const first = await api.createProject(projects, input);
    assert.equal(first.status, "completed");
    assert.equal(first.kind, "project_create");
    assert.equal(first.entityResult.name, "NewProject");
    const replay = await api.createProject(projects, input);
    assert.deepEqual(replay.entityResult, first.entityResult);
    assert.equal(f.calls.filter(row => row[0] === "createProject").length, 1);
    await assert.rejects(async () => api.createProject(projects, { ...input, name: "Different" }), { code: "IDEMPOTENCY_CONFLICT" });
    await assert.rejects(async () => api.createProject(projects, { ...input, requestId: "create-work-002", contributorAgentIds: [] }), { code: "INVALID_PROJECT_COMMAND" });
    await assert.rejects(async () => api.createProject(projects, { ...input, requestId: "create-work-003", primaryAgentId: "agent:missing" }), { code: "INVALID_PROJECT_COMMAND" });
    await assert.rejects(async () => api.createProject(projects, { ...input, requestId: "create-work-004" }, () => { throw Object.assign(new Error(), { code: "INVALID_CREDENTIAL" }); }), { code: "INVALID_CREDENTIAL" });
    assert.equal(f.calls.filter(row => row[0] === "createProject").length, 1);
    await assert.rejects(() => f.make({ entityCommands: {} }).projectCreationOptions(), { code: "CAPABILITY_UNSUPPORTED" });
  } finally { await f.close(); }
});

test("renaming a device row changes only that logical Session", async () => {
  const f = await fixture();
  try {
    const later = f.store.createWorkerSession({id:"session:later", projectId:"work:test", title:"Later", mainAgentId:"agent:test"});
    f.store.createSession({id:"session:later", title:"Later", projectId:"work:test", workerSessionId:later.id, sessionKind:"worker"});
    const receipt = await f.make().workerSessionCommand(workerSessions, f.task.id, "update",
      {requestId:"rename_history_0001", title:"History", titleSessionId:"session:task"});
    assert.equal(receipt.status, "completed");
    assert.equal(receipt.entityResult.title, "History");
    assert.equal(f.store.getSession("session:task").title, "History");
    assert.equal(f.store.getSession("session:later").title, "Later");
    assert.equal(f.store.getWorkerSession(f.task.id).title, "History");
  } finally { await f.close(); }
});

test("management projections are available to every paired device and mirror the desktop menu gates", async () => {
  const f = await fixture();
  try {
    const api = f.make();
    await assert.rejects(async () => f.make({ entityCommands: null }).workerSessionManagement(workerSessions, f.task.id), { code: "CAPABILITY_UNSUPPORTED", status: 409 });
    await assert.rejects(async () => api.workerSessionManagement(workerSessions, "session:missing"), { code: "TASK_NOT_FOUND", status: 404 });
    await assert.rejects(async () => api.projectManagement(projects, "work:missing"), { code: "PROJECT_NOT_FOUND", status: 404 });

    const management = await api.workerSessionManagement(workerSessions, f.task.id);
    assert.equal(management.schemaVersion, 1);
    assert.deepEqual(management.workerSession, { id: f.task.id, logicalSessionId: f.task.id, workerSessionId: f.task.id, projectId: "work:test", title: "Worker",
      lifecycleState: "todo", archived: false,
      autoTitleEnabled: true, coordinationEnabled: false, mainAgentId: "agent:test", deletionStatus: null });
    assert.deepEqual(new Set(management.agents.map(item => item.id)), new Set(["agent:test", "agent:outside"]));
    assert.equal("priorities" in management, false);
    assert.deepEqual(management.actions, {
      rename: { available: true, reason: null }, edit: { available: true, reason: null }, restart: { available: true, reason: null },
      archive: { available: true, reason: null }, unarchive: { available: false, reason: "TASK_NOT_ARCHIVED" }, delete: { available: true, reason: null } });

    f.setRestart({ available: false, reason: "PROVIDER_INITIALIZING" });
    assert.deepEqual((await api.workerSessionManagement(workerSessions, f.task.id)).actions.restart, { available: false, reason: "PROVIDER_INITIALIZING" });
    f.store.setWorkerSessionArchived(f.task.id, true);
    const archived = (await api.workerSessionManagement(workerSessions, f.task.id)).actions;
    assert.deepEqual(archived.archive, { available: false, reason: "TASK_ARCHIVED" });
    assert.deepEqual(archived.unarchive, { available: true, reason: null });
    f.store.setWorkerSessionArchived(f.task.id, false);
    f.store.db.run("UPDATE logical_sessions SET deletion_status='deleting' WHERE session_kind='worker' AND logical_session_id=?", [f.task.id]);
    const deleting = await api.workerSessionManagement(workerSessions, f.task.id);
    assert.equal(deleting.workerSession.deletionStatus, "deleting");
    assert.ok(Object.values(deleting.actions).every(a => a.available === false && a.reason === "TASK_DELETING"));
    assert.deepEqual((await api.projectManagement(projects, "work:test")).actions, { edit: { available: true, reason: null }, manageAutomation: { available:true, reason:null }, delete: { available: false, reason: "PROJECT_TASK_DELETING" } });
    f.store.db.run("UPDATE logical_sessions SET deletion_status=NULL WHERE session_kind='worker' AND logical_session_id=?", [f.task.id]);
    assert.deepEqual((await api.projectManagement(projects, "work:test")).project, { id: "work:test", name: "Project", description: "", tags: [], status: "active",
      sessionAutomation: {autoCleanupSessions:false, autoAdvanceSessions:false, revision:0} });
  } finally { await f.close(); }
});

test("deletion plan is inspected as the paired-device actor and never exposes host paths", async () => {
  const f = await fixture();
  try {
    const api = f.make();
    const plan = await api.workerSessionDeletionPlan(workerSessions, f.task.id);
    assert.deepEqual(f.calls, [["inspectWorkerSessionDeletion", f.task.id, { type: "user", id: "user:paired-device:device:test" }]]);
    assert.deepEqual(plan, { schemaVersion: 1, workerSessionId: f.task.id, parentWorkerSessionId: null, status: "risky", recoveryAvailable: false, associatedSessionCount: 1,
      selection:deletionSelection(f.task.id),sharedWorktree:false,preservedArtifactCount:0,childWorkerSessionIds: [],
      artifacts: [{ id: "artifact:a", title: "Plan" }],
      worktree: { branchName: "task/abc", dirty: true, mergedIntoMain: false, aheadOfMain: 2 },
      risks: [{ code: "DIRTY_WORKTREE", message: "uncommitted changes", files: ["a.swift", "/Volumes/PRIVATE/b.swift"], commitCount: 2 }], blockers: [] });
    assert.equal(JSON.stringify(plan).includes("/Volumes/PRIVATE/worktree"), false);
    assert.equal(JSON.stringify(plan).includes("secret"), false);
    const retry = f.make({entityCommands:{inspectWorkerSessionDeletion:async()=>({
      status:"safe", conflictCleanup:{state:"blocked",code:"TASK_DELETE_SCOPE_INVALID",message:"/Volumes/PRIVATE"}
    })}});
    const reviewed = await retry.workerSessionDeletionPlan(workerSessions, f.task.id);
    assert.equal(reviewed.status,"safe");
    assert.deepEqual(reviewed.conflictCleanup,{state:"blocked",reason:"上次回收未能确认原工作区和分支，请核对本次检查结果。"});
    const forbidden = f.make({ entityCommands: { inspectWorkerSessionDeletion: async () => { throw Object.assign(new Error("no"), { code: "TASK_DELETE_FORBIDDEN", status: 403 }); } } });
    await assert.rejects(async () => forbidden.workerSessionDeletionPlan(workerSessions, f.task.id), { code: "TASK_DELETE_FORBIDDEN", status: 403 });
    const broken = f.make({ entityCommands: { inspectWorkerSessionDeletion: async () => { throw new Error("git exploded at /Volumes/PRIVATE"); } } });
    await assert.rejects(async () => broken.workerSessionDeletionPlan(workerSessions, f.task.id), { code: "TASK_DELETION_INSPECTION_FAILED", status: 503 });
  } finally { await f.close(); }
});

test("paired deletion preserves explicit consent and rejects changes on replay", async () => {
  const f = await fixture();
  try {
    const api = f.make();
    const remove = input => api.workerSessionCommand(workerSessions, f.task.id, "delete", {selection:deletionSelection(f.task.id),...input});
    for (const value of [false, true]) {
      const requestId = "req_delete_" + value;
      const result = await remove({ requestId, stopRunning: value });
      assert.equal(result.entityResult.operationId, "op:1");
      assert.deepEqual(await remove({ requestId, stopRunning: value }), result);
      await assert.rejects(remove({ requestId, stopRunning: !value }), { code: "IDEMPOTENCY_CONFLICT" });
      assert.equal(f.calls.length, 1);
      const [, , input] = f.calls.pop();
      assert.equal(input.stopRunning, value);
    }
  } finally { await f.close(); }
});

test("task commands validate closed DTOs before any receipt is journaled", async () => {
  const f = await fixture();
  try {
    const api = f.make();
    const bad = [
      ["update", { requestId: "short", title: "X" }], ["update", { requestId: "req_00000001" }],
      ["update", { requestId: "req_00000001", title: "bad name!" }], ["update", { requestId: "req_00000001", title: "" }],
      ["update", { requestId: "req_00000001", title: "Renamed", priority: "high" }], ["update", { requestId: "req_00000001", executionStatus: "running" }],
      ["update", { requestId: "req_00000001", lifecycleState: "done" }], ["update", { requestId: "req_00000001", description: "x".repeat(16_001) }],
      ["update", { requestId: "req_00000001", autoTitleEnabled: "false" }],
      ["archive", { requestId: "req_00000001", archived: "yes" }], ["archive", { requestId: "req_00000001" }],
      ["restart", { requestId: "req_00000001", force: true }],
      ["delete", { requestId: "req_00000001", mode: "hard" }], ["delete", { requestId: "req_00000001", artifactDisposition: "purge" }],
      ["delete", { requestId: "req_00000001", selection:{...deletionSelection(f.task.id),processKeys:[]} }],
      ["delete", { requestId: "req_00000001", selection:deletionSelection(f.task.id),deleteAssociatedWorkerSessions: true }],
      ["delete", { requestId: "req_00000001", deleteAssociatedTasks: false }],
      ["delete", { requestId: "req_00000001", deleteAssociatedTasks: true, deleteAssociatedWorkerSessions: false }],
      ["delete", { requestId: "req_00000001", deleteWorktree: "no" }], ["delete", { requestId: "req_00000001", worktreePath: "/x" }]
    ];
    for (const [command, input] of bad) {
      await assert.rejects(async () => api.workerSessionCommand(workerSessions, f.task.id, command, input), { code: "INVALID_TASK_COMMAND", status: 400 }, JSON.stringify([command, input]));
    }
    await assert.rejects(async () => api.workerSessionCommand(workerSessions, f.task.id, "update", { requestId: "req_00000001", mainAgentId: "agent:missing" }), { code: "AGENT_NOT_FOUND", status: 404 });
    await assert.rejects(async () => api.workerSessionCommand(workerSessions, f.task.id, "complete", { requestId: "req_00000001" }), { code: "ROUTE_NOT_AVAILABLE", status: 404 });
    await assert.rejects(async () => api.projectCommand(projects, "work:test", "update", { requestId: "req_00000001" }), { code: "INVALID_PROJECT_COMMAND", status: 400 });
    await assert.rejects(async () => api.projectCommand(projects, "work:test", "update", { requestId: "req_00000001", avatarPath: "/x" }), { code: "INVALID_PROJECT_COMMAND", status: 400 });
    await assert.rejects(async () => api.projectCommand(projects, "work:test", "delete", { requestId: "req_00000001", force: true }), { code: "INVALID_PROJECT_COMMAND", status: 400 });
    assert.equal(f.calls.length, 0);
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM client_command_receipts").count, 0);
  } finally { await f.close(); }
});

test("commands dispatch through shared services once, replay receipts and classify outcomes", async () => {
  const f = await fixture();
  try {
    const api = f.make();
    const update = await api.workerSessionCommand(workerSessions, f.task.id, "update", { requestId: "req_update_1", title: "Renamed", autoTitleEnabled: false });
    assert.equal(update.status, "completed");
    assert.equal(update.kind, "worker_session_update");
    assert.deepEqual(update.entityResult, { workerSessionId: f.task.id, title: "Renamed" });
    assert.equal(update.workerSessionResult, undefined);
    assert.equal("priority" in f.store.getWorkerSession(f.task.id), false);
    assert.equal(f.store.getWorkerSession(f.task.id).auto_title_enabled, 0);
    assert.deepEqual(f.calls.pop(), ["updateWorkerSession", f.task.id, { title: "Renamed", autoTitleEnabled: false }]);
    // Same request replays the receipt; a changed payload is a conflict; neither re-dispatches.
    assert.deepEqual(await f.make().workerSessionCommand(workerSessions, f.task.id, "update", { requestId: "req_update_1", title: "Renamed", autoTitleEnabled: false }), update);
    await assert.rejects(async () => api.workerSessionCommand(workerSessions, f.task.id, "update", { requestId: "req_update_1", title: "Other" }), { code: "IDEMPOTENCY_CONFLICT", status: 409 });
    assert.equal(f.calls.length, 0);
    assert.deepEqual(await api.receipt(workerSessions, "req_update_1"), update);

    const archive = await api.workerSessionCommand(workerSessions, f.task.id, "archive", { requestId: "req_archive_1", archived: true });
    assert.deepEqual(archive.entityResult, { workerSessionId: f.task.id, archived: true });
    assert.equal(Boolean(f.store.getWorkerSession(f.task.id).archived), true);
    assert.deepEqual((await api.workerSessionCommand(workerSessions, f.task.id, "archive", { requestId: "req_archive_2", archived: false })).entityResult, { workerSessionId: f.task.id, archived: false });
    // The store refuses to archive a running Task with a 409 code: a definite rejection, not an unknown outcome.
    f.store.db.run("UPDATE logical_sessions SET execution_status='running' WHERE session_kind='worker' AND logical_session_id=?", [f.task.id]);
    const busy = await api.workerSessionCommand(workerSessions, f.task.id, "archive", { requestId: "req_archive_3", archived: true });
    assert.equal(busy.status, "rejected");
    assert.equal(busy.errorCode, "TASK_ARCHIVE_BUSY");
    assert.equal(Boolean(f.store.getWorkerSession(f.task.id).archived), false);
    f.store.db.run("UPDATE logical_sessions SET execution_status='idle' WHERE session_kind='worker' AND logical_session_id=?", [f.task.id]);

    const restart = await api.workerSessionCommand(workerSessions, f.task.id, "restart", { requestId: "req_restart_1" });
    assert.deepEqual(restart.entityResult, { workerSessionId: f.task.id, status: "restarted" });
    const [, , context] = f.calls.pop();
    assert.equal(context.source, "client-device");
    assert.match(context.idempotencyKey, /^task-restart:device:[a-f0-9]{64}$/);
    assert.equal(JSON.stringify(restart).includes("PRIVATE"), false);

    const remove = await api.workerSessionCommand(workerSessions, f.task.id, "delete", { requestId: "req_delete_1", selection:deletionSelection(f.task.id), mode: "force", acknowledgeDataLoss: true, artifactDisposition: "retain" });
    assert.deepEqual(remove.entityResult, { workerSessionId: f.task.id, operationId: "op:1", state: "queued" });
    const [, , input, actor] = f.calls.pop();
    assert.deepEqual(actor, { type: "user", id: "user:paired-device:device:test" });
    assert.deepEqual({ ...input, idempotencyKey: undefined }, { selection:deletionSelection(f.task.id), mode: "force", deleteWorktree: true, artifactDisposition: "retain", acknowledgeDataLoss: true, idempotencyKey: undefined });
    assert.match(input.idempotencyKey, new RegExp(`^task-delete:${f.task.id}:device:[a-f0-9]{64}$`));

    // Validation errors thrown by the shared services (no HTTP status) are still definite rejections.
    await assert.rejects(api.workerSessionCommand(workerSessions, f.task.id, "update", { requestId: "req_update_2", mainAgentId: "agent:test", acceptanceCriteria: "x" }), { code: "INVALID_TASK_COMMAND" });
    const lost = f.make({ entityCommands: { updateWorkerSession: async () => { throw new Error("socket hang up"); } } });
    const uncertain = await lost.workerSessionCommand(workerSessions, f.task.id, "update", { requestId: "req_update_3", title: "Lost" });
    assert.equal(uncertain.status, "unknown");
    assert.equal(uncertain.errorCode, "TASK_UPDATE_OUTCOME_UNCERTAIN");
    assert.deepEqual(await lost.workerSessionCommand(workerSessions, f.task.id, "update", { requestId: "req_update_3", title: "Lost" }), uncertain, "never auto-replayed");

    // Project commands: rename then delete; a deleting Task blocks Project deletion with a definite code.
    const project = await api.projectCommand(projects, "work:test", "update", { requestId: "req_work_1", name: "Renamed" });
    assert.deepEqual(project.entityResult, { projectId: "work:test", name: "Renamed" });
    assert.equal(project.kind, "project_update");
    const updated = await api.projectCommand(projects, "work:test", "update", { requestId: "req_work_tags", tags: [" remote ", "remote"] });
    assert.equal(updated.status, "completed");
    assert.deepEqual((await api.projectManagement(projects, "work:test")).project.tags, ["remote"]);
    const shared = await api.projectManagement({ ...projects, sshWorkspace: true }, "work:test");
    assert.deepEqual(shared.actions, (await api.projectManagement(projects, "work:test")).actions);
    assert.equal(shared.actions.delete.available, true);
    await assert.rejects(api.projectCommand(projects, "work:test", "update", { requestId: "req_work_bad_tags", tags: [123] }),
      { code:"INVALID_PROJECT_COMMAND" });
    f.store.db.run("UPDATE logical_sessions SET deletion_status='deleting' WHERE session_kind='worker' AND logical_session_id=?", [f.task.id]);
    const blocked = await api.projectCommand(projects, "work:test", "delete", { requestId: "req_work_2" });
    assert.equal(blocked.status, "rejected");
    assert.equal(blocked.errorCode, "PROJECT_TASK_DELETING");
    const deletingRestart = await api.workerSessionCommand(workerSessions, f.task.id, "restart", { requestId: "req_restart_2" });
    assert.deepEqual([deletingRestart.status, deletingRestart.errorCode], ["rejected", "TASK_DELETING"]);
    assert.equal(f.calls.some(([name]) => name === "restartWorkerSession"), false);
    f.store.db.run("UPDATE logical_sessions SET deletion_status=NULL WHERE session_kind='worker' AND logical_session_id=?", [f.task.id]);
    f.store.deleteSession(f.task.id);
    f.store.deleteWorkerSession(f.task.id);
    const deleted = await api.projectCommand(projects, "work:test", "delete", { requestId: "req_work_3" });
    assert.deepEqual(deleted.entityResult, { projectId: "work:test" });
    assert.equal(f.store.getProject("work:test"), null);
  } finally { await f.close(); }
});

test("revalidation catches a changed device identity before dispatch and concurrent requests dispatch once", async () => {
  const f = await fixture();
  try {
    const api = f.make();
    await assert.rejects(async () => api.workerSessionCommand(workerSessions, f.task.id, "archive", { requestId: "req_revoked_1", archived: true },
      () => ({ deviceId: "device:other" })), { code: "INVALID_CREDENTIAL", status: 401 });
    assert.equal(f.calls.length, 0);
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM client_command_receipts").count, 0);
    const results = await Promise.all([
      api.workerSessionCommand(workerSessions, f.task.id, "update", { requestId: "req_race_1", title: "Raced" }, () => workerSessions),
      api.workerSessionCommand(workerSessions, f.task.id, "update", { requestId: "req_race_1", title: "Raced" }, () => workerSessions)
    ]);
    assert.ok(results.every(result => ["completed", "dispatching"].includes(result.status)));
    assert.equal(f.calls.filter(([name]) => name === "updateWorkerSession").length, 1);
    assert.deepEqual((await api.receipt(workerSessions, "req_race_1")).entityResult, { workerSessionId: f.task.id, title: "Raced" });
  } finally { await f.close(); }
});

test("conflict cleanup receipts expose a safe reason without the host diagnostic", async () => {
  const f = await fixture();
  try {
    const api = f.make({ entityCommands: { inspectWorkerSessionDeletion: async () => ({
      status: "safe", conflictCleanup: { state: "blocked", code: "CONFLICT_CLEANUP_WAITING_INPUT",
        reason: "private /Volumes/PRIVATE", operationId: "host-only" }
    }) } });
    const plan = await api.workerSessionDeletionPlan(workerSessions, f.task.id);
    assert.equal(plan.status, "safe");
    assert.deepEqual(plan.conflictCleanup, { state: "blocked", reason: "冲突处理会话还有待答问题。" });
    assert.doesNotMatch(JSON.stringify(plan), /PRIVATE|host-only/);
  } finally { await f.close(); }
});

test("deletion confirmation omits process information from the paired client", async () => {
  const f = await fixture();
  try {
    const api = f.make({ entityCommands: { inspectWorkerSessionDeletion: async () => ({
      status: "blocked", blockers: [{ code: "TASK_BACKGROUND_WORK_RUNNING", message: "running",
        processes: [{ pid: 123, executablePath: "/opt/node", workingDirectory: "/work/backend",
          state: "waiting", parentPid: 1, orphaned: true, canStop: true, environment: "secret", arguments: "secret" }] }]
    }) } });
    const plan = await api.workerSessionDeletionPlan(workerSessions, f.task.id);
    assert.equal(Object.hasOwn(plan.blockers[0], "processes"), false);
    assert.equal(JSON.stringify(plan).includes("secret"), false);
  } finally { await f.close(); }
});

test("project deletion review is scoped, redacted and rejected after membership changes", async t => {
  const f = await fixture();
  t.after(f.close);
  const api=f.make(), identity={...projects,resourceWritesAllowed:true};
  const management=actor=>api.projectManagement(actor,"work:test");
  assert.equal((await management({...identity,sshWorkspace:true,resourceWritesAllowed:false})).project.deletionImpact,undefined);
  const impact=(await management(identity)).project.deletionImpact;
  assert.deepEqual((await management({...identity,sshWorkspace:true})).project.deletionImpact,impact);
  assert.equal(impact.tasks,1);
  assert.deepEqual(Object.keys(impact).sort(),["archived","stamp","tasks"]);
  f.store.deleteSession(f.task.id);
  f.store.deleteWorkerSession(f.task.id);
  const command = {requestId:"req_project_delete_1",expectedImpact:impact.stamp};
  const result=await api.projectCommand(identity,"work:test","delete",command);
  assert.equal(result.errorCode,"PROJECT_IMPACT_CHANGED");
  assert.equal(f.calls.filter(([name])=>name==="deleteProject").length,0);
  const latest=(await management(identity)).project.deletionImpact;
  assert.equal(latest.tasks,0);
  const receipt=await api.projectCommand(identity,"work:test","delete",{...command,requestId:"req_project_delete_2",expectedImpact:latest.stamp});
  assert.equal(receipt.status,"completed");
});
