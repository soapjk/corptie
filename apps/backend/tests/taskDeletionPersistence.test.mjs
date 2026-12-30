import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { eraseSessionRowsPage, logicalSessionCleanupStage } from "../src/store/sessionErasure.mjs";
import { TaskDeletionService } from "../src/application/taskDeletionService.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

const localUser = { type: "user", id: "user:local-macos" };

test("finalization retires only the checkout matching the removal receipt and its observation", async t => {
  const f = await fixture();
  t.after(async () => { await f.store.close(); await rm(f.directory, {recursive:true, force:true}); });
  const {store,directory} = f, projectId="work:delete", repositoryId="repository:test";
  store.createWorkspace({workspaceId:"workspace:test",kind:"linkedLocal",ownership:"userManaged",rootPath:directory});
  store.db.run("INSERT INTO git_repositories VALUES(?,?,?,?,?)",
    [repositoryId,"workspace:test",join(directory,".git"),"2026-01-01","2026-01-01"]);
  for (const name of ["removed","newer","main","different"]) {
    const path=join(directory,name), worktreeId="worktree:"+name;
    store.db.run(`INSERT INTO git_worktrees(worktree_id,repository_id,path,canonical_path,is_main,availability,observed_at,inventory_version)
      VALUES(?,?,?,?,?,'available',?,'test')`, [worktreeId,repositoryId,path,path,Number(name==="main"),name==="newer"?"9999":"2000"]);
    const workerSessionId=store.createWorkerSession({projectId,title:name,mainAgentId:"agent:deletion"}).id;
    const target={workerSessionId,projectId,repositoryId,worktreeId,path};
    const {operationId}=store.beginWorkerSessionDeletionOperation(workerSessionId,{target,actor:localUser},"delete:"+name);
    store.markWorkerSessionWorktreeRemoved(workerSessionId);
    store.updateWorkerSessionDeletionOperation(operationId,{state:"running",stage:"finalizing",result:{cleanup:{
      worktreeRemoved:true,sourceWorktreeId:worktreeId,sourcePath:name==="different"?directory:path
    }}});
    store.finalizeWorkerSessionDeletion(workerSessionId);
    assert.equal(store.selectOne("SELECT availability FROM git_worktrees WHERE worktree_id=?",[worktreeId]).availability,
      name==="removed"?"missing":"available");
  }
});

test("durable deletion ignores client target overrides and preserves authenticated actor", async () => {
  const f = await fixture();
  try {
    const accepted = await f.deletion.request("session:worker-delete", {
      idempotencyKey: "delete:bound", target: { workerSessionId: "session:worker-other", path: "/unrelated" },
      actor: { type: "user", id: "user:forged" }
    }, localUser);
    await f.deletion.inFlight.get(accepted.operation.operationId);
    const operation = (await f.deletion.getOperation(accepted.operation.operationId));
    assert.equal(operation.state, "succeeded");
    assert.equal(operation.input.target.workerSessionId, "session:worker-delete");
    assert.equal(operation.input.target.path, null);
    assert.deepEqual(operation.input.actor, localUser);
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("deletion admission rechecks the selected logical owner after preflight", async () => {
  const f = await fixture();
  try {
    const selectedSession = attachProjection(f);
    const actor = { ...localUser, selectedSessionId: selectedSession.id, selectedLogicalSessionId: selectedSession.logicalSessionId,
      selectedProjectId: selectedSession.projectId };
    assert.equal((await f.deletion.inspect("session:worker-delete", actor)).status, "safe");
    const admit = owner => f.store.beginWorkerSessionDeletionOperation("session:worker-delete", { actor: localUser }, "delete:chosen", { selectedSession: owner });
    assert.throws(() => admit({ ...selectedSession, logicalSessionId: "logical:other" }), { code: "TASK_DELETE_SCOPE_INVALID" });
    assert.throws(() => admit({...selectedSession,id:"session:replacement"}),{code:"TASK_DELETE_SCOPE_INVALID"});
    assert.equal(f.store.getWorkerSession("session:worker-delete").deletion_status,null);
    assert.equal(f.store.getWorkerSession("session:worker-delete").legacy_session_id,selectedSession.id);
    assert.equal(admit(selectedSession).state, "queued");
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("recovery uses the exact reserved worker without repeating confirmation", async () => {
  const f = await fixture();
  try {
    const old = f.store.beginWorkerSessionDeletionOperation("session:worker-delete", { mode: "safe", actor: localUser,
      target:{workerSessionId:"session:worker-delete",parentWorkerSessionId:null,bindingRevision:null,sessionIds:[],artifactIds:[]} }, "legacy:unbound");
    assert.equal((await f.deletion.recoverInterruptedDeletions()), 1);
    await f.deletion.inFlight.get(old.operationId);
    const result = (await f.deletion.getOperation(old.operationId));
    assert.equal(result.state, "succeeded");
    assert.equal(result.errorCode, null);
    assert.equal(f.store.getWorkerSession("session:worker-delete"), null);
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("leaf retirement survives reload and retains parent identity without retiring the parent", async () => {
  const f = await fixture();
  try {
    const parent = f.store.getWorkerSession("session:worker-delete");
    f.store.createWorkerSession({ id: "session:worker-child", projectId: parent.project_id, title: "Child", parentWorkerSessionId: parent.id }, {},
      { expectedParentResourceVersion: parent.ownership_revision });
    const before = f.store.getWorkerSession(parent.id).hierarchy_revision;
    const accepted = await f.deletion.request("session:worker-child", { idempotencyKey: "leaf:retire" }, localUser);
    await f.deletion.inFlight.get(accepted.operation.operationId);
    assert.equal((await f.deletion.getOperation(accepted.operation.operationId)).state, "succeeded");
    assert.ok(f.store.getWorkerSession(parent.id));
    assert.equal(f.store.getWorkerSession(parent.id).hierarchy_revision, before + 1);
    assert.equal(f.store.hasWorkerSessionChildren(parent.id), false);
    await f.store.close();
    f.store = new CorptieStore({ dbPath: f.dbPath, configPath: f.configPath });
    await f.store.initialize();
    assert.equal(f.store.getWorkerSession("session:worker-child"), null);
    assert.equal(f.store.selectOne("SELECT parent_logical_session_id FROM logical_sessions WHERE logical_session_id='session:worker-child'").parent_logical_session_id, parent.id);
    assert.ok(f.store.getWorkerSession(parent.id));
    assert.deepEqual(f.store.selectAll("PRAGMA foreign_key_check"), []);
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("resuming erasure removes the delegated shadow separately and retains the main worker receipt", async t => {
  const f = await fixture();
  t.after(async () => { await f.store.close(); await rm(f.directory, {recursive:true, force:true}); });
  const {store} = f;
  const main = store.getWorkerSession("session:worker-delete");
  const reserve = (id, title) => store.createWorkerSession({
    id, projectId:main.project_id, title, mainAgentId:main.role_id
  });
  const shadow = reserve("session:shadow", "Shadow");
  const other = reserve("session:other", "Other");
  const now = new Date().toISOString();
  store.db.run(`INSERT INTO coordination_shadow_sessions
    (main_session_id,parent_worker_session_id,shadow_session_id,state,scope_json,created_at,updated_at)
    VALUES (?,?,?,'ready','{}',?,?)`, [main.id,main.id,shadow.id,now,now]);
  const find = id => store.selectOne("SELECT logical_session_id AS id FROM logical_sessions WHERE logical_session_id=?", [id]);
  const resume = (logicalSessionId, sessionId) => store.runInTransaction(() => eraseSessionRowsPage(store, {
    workerSessionId:main.id, logicalSessionId, sessionId, cleanupStage:logicalSessionCleanupStage
  }));
  assert.throws(() => resume(other.id, "session:old"), {code:"CLEANUP_SCOPE_CHANGED"});
  assert.throws(() => resume(null, main.id), {code:"CLEANUP_SCOPE_CHANGED"});
  resume(shadow.id, "session:public-shadow");
  assert.ok(!find(shadow.id));
  assert.equal(find(main.id).id, main.id);
  resume(main.id, "session:public-main");
  assert.equal(find(main.id).id, main.id);
  assert.equal(find(other.id).id, other.id);
});

function attachProjection(f) {
  const id = "session:worker-delete";
  const logicalSessionId="session:worker-delete", projectId="work:delete";
  f.store.createSession({id,title:"Chosen",provider:"codex-app-server",agentId:"agent:deletion",
    sessionKind:"worker",projectId,workerSessionId:logicalSessionId,cwd:f.directory,status:"idle"});
  f.store.createLogicalSessionRoute({logicalSessionId,legacySessionId:id,sessionKind:"worker",projectId,
    providerId:"codex-app-server",providerThreadId:"thread:chosen",providerSessionId:"thread:chosen",boundCwd:f.directory});
  return {id,logicalSessionId,projectId};
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-task-delete-"));
  const dbPath = join(directory, "corptie.sqlite");
  const configPath = join(directory, "config.json");
  const store = new CorptieStore({ dbPath, configPath });
  await store.initialize();
  const agent = store.createAgent({ id: "agent:deletion", name: "Deletion", role: "independentContributor" });
  store.createProject({ id: "work:delete", name: "Deletion" });
  store.createWorkerSession({ id: "session:worker-delete", projectId: "work:delete", title: "Deleteme", mainAgentId: agent.agentId });
  const changed = [];
  const deletion = new TaskDeletionService({
    store:projectWorkspaceTestStore(store),
    authorize: ({ actor }) => actor?.type === "user" && actor.id === "user:local-macos",
    inspectWorktree: async () => ({ status: "none", worktree: null, blocker: null }),
    removeWorktree: async () => assert.fail("metadata-only deletion must not clean a Worktree"),
    deleteSession: async (sessionId) => store.deleteSession(sessionId),
    handleArtifacts: async ({ artifacts, disposition }) => {
      for (const artifact of artifacts ?? []) {
        if (disposition === "project") {
          store.updateArtifact(artifact.artifactId, {
            visibility: "project_private", scope: "project", boundSessionId: null
          });
        } else if (disposition === "delete") {
          store.updateArtifact(artifact.artifactId, {
            status: "revoked", boundSessionId: null
          });
        }
      }
      return { disposition, artifactIds: (artifacts ?? []).map((artifact) => artifact.artifactId) };
    },
    onChanged: (type, payload) => changed.push({ type, payload })
  });
  return { directory, dbPath, configPath, store, deletion, changed };
}

async function finishDeletion(deletion, options, actor) {
  const {operation} = await deletion.request("session:worker-delete",options,actor);
  await deletion.inFlight.get(operation.operationId);
  const result = await deletion.getOperation(operation.operationId);
  assert.equal(result.state,"succeeded",result.errorMessage);
  return result.result;
}

test("authorized deletion removes Task from detail and list and remains deleted after Store reload", async () => {
  const f = await fixture();
  try {
    const result = await finishDeletion(f.deletion, { mode: "safe" }, localUser);
    assert.equal(result.ok, true);
    assert.equal(f.store.getWorkerSession("session:worker-delete"), null);
    assert.equal(f.store.listWorkerSessions().some((item) => item.id === "session:worker-delete"), false);
    assert.deepEqual(f.changed.map(event=>event.payload.action),["deletion-started","deleted"]);
    assert.equal(f.changed[1].payload.entity.id,"session:worker-delete");
    const receipt = f.store.selectOne("SELECT title, creation_intent_json FROM logical_sessions WHERE logical_session_id=?",["session:worker-delete"]);
    assert.equal(receipt.title,"");
    assert.equal(receipt.creation_intent_json,null);

    await f.store.close();
    f.store = new CorptieStore({ dbPath: f.dbPath, configPath: f.configPath });
    await f.store.initialize();
    assert.equal(f.store.getWorkerSession("session:worker-delete"), null);
    assert.equal(f.store.listWorkerSessions().some((item) => item.id === "session:worker-delete"), false);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("deletion request returns a durable operation before slow cleanup completes", async () => {
  const f = await fixture();
  try {
    let releaseCleanup, enterCleanup;
    const cleanupStarted = new Promise(resolve => { enterCleanup = resolve; });
    const cleanupGate = new Promise((resolve) => { releaseCleanup = resolve; });
    f.deletion.deleteSession = async (sessionId) => {
      enterCleanup();
      await cleanupGate;
      return f.store.deleteSession(sessionId);
    };
    const {id} = attachProjection(f);
    f.store.upsertSession({...f.store.getSession(id),status:"running"});
    const {selection} = await f.deletion.review(id,localUser);
    let stops=0;
    f.deletion.store = Object.create(f.deletion.store, {
      listSessionsByWorkerSession:{value:assert.fail}, getSessionRuntimeBlocker:{value:assert.fail}
    });
    f.deletion.stopSession = async (sessionId,owner) => {
      assert.equal(sessionId,id);
      const scope = await f.deletion.store.prepareWorkerSessionDeletionSessionStop(sessionId,owner);
      assert.equal(scope.active,true);
      stops++;
      return f.deletion.store.commitWorkerSessionDeletionSessionStop(scope);
    };
    f.store.renameSession(id,"Renamed before clicking");
    const inspect = f.deletion.inspect.bind(f.deletion);
    let inspections = 0;
    f.deletion.inspect = (...args) => { inspections++; return inspect(...args); };
    const accepted = await f.deletion.request("session:worker-delete", {
      selection,stopRunning:true,mode: "safe", idempotencyKey: "delete:slow"
    }, localUser);
    assert.equal(accepted.accepted, true);
    assert.equal(accepted.operation.state, "queued");
    assert.equal(f.store.getWorkerSession("session:worker-delete").deletion_status, "deleting");
    await Promise.race([cleanupStarted, f.deletion.inFlight.get(accepted.operation.operationId).then(result => assert.fail(result.errorMessage))]);
    try {
      assert.equal((await f.deletion.getOperation(accepted.operation.operationId)).state,"running");
      assert.equal(inspections,0);
      assert.equal(stops,1);
      assert.deepEqual((await f.deletion.getOperation(accepted.operation.operationId)).input.target,accepted.operation.input.target);
      assert.equal(f.store.listSessions().some(s=>s.id===id),false);
      assert.equal(f.store.upsertTimelineItemProjection(id,{id:"late",type:"agentMessage",text:"late"}),false);
      assert.equal(f.store.upsertSession({...f.store.getSession(id),title:"late"}),false);
      assert.equal(f.store.getSessionItem(id,"late"),null);
      assert.equal(f.store.getSession(id).title,"Renamed before clicking");
    } finally { releaseCleanup(); }
    await f.deletion.inFlight.get(accepted.operation.operationId);
    assert.equal((await f.deletion.getOperation(accepted.operation.operationId)).state, "succeeded");
    const replay = await f.deletion.request("session:worker-delete", {
      mode: "safe", idempotencyKey: "delete:slow"
    }, localUser);
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.operation.operationId, accepted.operation.operationId);
    assert.equal(replay.operation.state, "succeeded");
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("a bound Artifact can move to Project scope while deleting its Task", async () => {
  const f = await fixture();
  try {
    const session=attachProjection(f);
    f.store.createArtifactMetadata({
      artifactId: "artifact:blocker",
      projectId: "work:delete",
      title: "Required evidence",
      visibility: "session_private", scope:"session",
      boundSessionId: session.id,
      actorId: localUser.id,
      createdAt: "2026-08-26T00:00:00.000Z"
    });
    await finishDeletion(f.deletion, {
      mode: "safe", artifactDisposition: "project"
    }, localUser);
    const artifact = f.store.getArtifact("artifact:blocker");
    assert.equal(artifact.visibility, "project_private");
    assert.equal(artifact.scope, "project");
    assert.equal(artifact.boundSessionId, null);
    assert.equal(f.store.getWorkerSession("session:worker-delete"), null);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("deletion removes associated Worker Session history instead of detaching it", async () => {
  const f = await fixture();
  try {
    f.store.upsertSession({
      id: "session:worker-delete",
      title: "Delete history",
      agent: "Delete",
      agentId: "agent:deletion",
      provider: "codex-app-server",
      status: "complete",
      sessionKind: "worker",
      projectId: "work:delete",
      workerSessionId: "session:worker-delete"
    });
    f.store.upsertTimelineItemProjection("session:worker-delete", {
      id: "message:delete",
      type: "userMessage",
      text: "private history",
      createdAt: "2026-08-27T00:00:00.000Z"
    });

    const plan = await f.deletion.inspect("session:worker-delete", localUser);
    assert.equal(plan.associatedSessionCount, 1);
    const result = await finishDeletion(f.deletion, { mode: "safe" }, localUser);

    assert.deepEqual(result.resources.deletedSessionIds, ["session:worker-delete"]);
    assert.equal(f.store.getSession("session:worker-delete"), null);
    assert.equal(f.store.selectOne("SELECT id FROM session_items WHERE session_id=?", ["session:worker-delete"]), null);
    assert.equal(f.store.getWorkerSession("session:worker-delete"), null);
    assert.deepEqual(f.store.selectAll("PRAGMA foreign_key_check"), []);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("deletion retires a Task while preserving a legacy immutable cancellation audit", async () => {
  const f = await fixture();
  try {
    f.store.db.run(`INSERT INTO session_cancellation_operations (
      operation_id, worker_session_id, project_id, source_type, actor_session_id,
      authority_type, authority_id, reason, idempotency_key, input_fingerprint,
      resource_version_before, resource_version_after, canceled_at, created_at
    ) VALUES ('legacy-cancellation', 'session:worker-delete', 'work:delete', 'legacy', NULL,
      'user', 'user:local-macos', 'Legacy audit', 'legacy-cancellation', 'fingerprint',
      1, 2, '2026-08-30T00:00:00.000Z', '2026-08-30T00:00:00.000Z')`);

    const result = await finishDeletion(f.deletion, { mode: "safe" }, localUser);

    assert.equal(result.ok, true);
    assert.equal(f.store.getWorkerSession("session:worker-delete"), null);
    assert.equal(f.store.listWorkerSessions().some((item) => item.id === "session:worker-delete"), false);
    assert.equal(
      f.store.selectOne("SELECT deletion_status FROM logical_sessions WHERE logical_session_id=?", ["session:worker-delete"]).deletion_status,
      "deleted"
    );
    assert.equal(
      f.store.selectOne("SELECT reason FROM session_cancellation_operations WHERE operation_id='legacy-cancellation'").reason,
      "Legacy audit"
    );
    assert.deepEqual(f.store.selectAll("PRAGMA foreign_key_check"), []);

    await f.store.close();
    f.store = new CorptieStore({ dbPath: f.dbPath, configPath: f.configPath });
    await f.store.initialize();
    assert.equal(f.store.getWorkerSession("session:worker-delete"), null);
    assert.ok(f.store.selectOne("SELECT operation_id FROM session_cancellation_operations WHERE operation_id='legacy-cancellation'"));
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});


test("root deletion cascades real child records and preserves unrelated Tasks across retry",async()=>{
  const f=await fixture();
  try {
    const parent=f.store.getWorkerSession("session:worker-delete");
    f.store.createWorkerSession({id:"session:worker-cascade",projectId:parent.project_id,title:"Child",parentWorkerSessionId:parent.id},{},{});
    f.store.createWorkerSession({id:"session:worker-unrelated",projectId:parent.project_id,title:"Unrelated"},{},{});
    const accepted=await f.deletion.request(parent.id,{idempotencyKey:"cascade"},localUser);
    await f.deletion.inFlight.get(accepted.operation.operationId);
    assert.equal((await f.deletion.getOperation(accepted.operation.operationId)).state,"succeeded");
    assert.equal(f.store.getWorkerSession("session:worker-cascade"),null);
    assert.equal(f.store.getWorkerSession(parent.id),null);
    assert.ok(f.store.getWorkerSession("session:worker-unrelated"));
    assert.equal((await f.deletion.request(parent.id,{idempotencyKey:"cascade"},localUser)).idempotentReplay,true);
    assert.deepEqual(f.store.selectAll("PRAGMA foreign_key_check"),[]);
  } finally {await f.store.close();await rm(f.directory,{recursive:true,force:true});}
});


test("same-key failed cleanup resumes once, preserves intent and skips removed Worktree", async () => {
  const f = await fixture();
  try {
    let removals = 0;
    let transfers = 0;
    f.deletion.inspectWorktree = async () => ({ status: "available", worktree: { worktreeId: "tree:one", path: f.directory, mergedIntoMain: true } });
    f.deletion.removeWorktree = async () => { removals++; return { worktreeRemoved: true }; };
    f.deletion.handleArtifacts = async () => {
      if (++transfers === 1) throw Object.assign(new Error("transfer interrupted"), { code: "ARTIFACT_IDEMPOTENCY_CONFLICT" });
      return { disposition: "project", artifactIds: [] };
    };
    const input = { idempotencyKey: "resume:one", artifactDisposition: "project" };
    const first = await f.deletion.request("session:worker-delete", input, localUser);
    await f.deletion.inFlight.get(first.operation.operationId);
    const failed = (await f.deletion.getOperation(first.operation.operationId));
    assert.equal(failed.state, "failed");
    assert.equal(removals, 1);
    await assert.rejects(f.deletion.request("session:worker-delete", input, { type: "user", id: "someone-else" }), { code: "TASK_DELETE_FORBIDDEN" });
    await assert.rejects(f.deletion.request("session:worker-delete", { ...input, artifactDisposition: "delete" }, localUser), { code: "TASK_DELETE_IDEMPOTENCY_CONFLICT" });
    f.deletion.authorize = () => false;
    await assert.rejects(f.deletion.request("session:worker-delete", input, localUser), { code: "TASK_DELETE_FORBIDDEN" });
    f.deletion.authorize = () => true;
    const retries = await Promise.all([f.deletion.request("session:worker-delete", input, localUser), f.deletion.request("session:worker-delete", input, localUser)]);
    assert.ok(retries.every(r => r.operation.operationId === first.operation.operationId));
    await f.deletion.inFlight.get(first.operation.operationId);
    const done = (await f.deletion.getOperation(first.operation.operationId));
    assert.equal(done.state, "succeeded");
    assert.equal(done.attempt, failed.attempt + 1);
    assert.equal(removals, 1);
    assert.equal(transfers, 2);
    assert.equal(done.input.artifactDisposition, "project");
    assert.equal(f.store.getWorkerSession("session:worker-delete"), null);
    const port = projectWorkspaceTestStore(f.store);
    const late = await port.beginAuthorizedWorkerSessionDeletion("session:worker-delete", failed.input, input.idempotencyKey, {retryFailed:true});
    assert.equal(late.operationId, done.operationId);
    assert.equal(late.state, "succeeded");
    await assert.rejects(port.beginAuthorizedWorkerSessionDeletion("session:worker-delete",
      {...failed.input, actor:{type:"user",id:"someone-else"}}, input.idempotencyKey, {retryFailed:true}),
      {code:"TASK_DELETE_FORBIDDEN"});
    const replay = await f.deletion.request("session:worker-delete", input, localUser);
    assert.equal(replay.operation.state, "succeeded");
    assert.equal(transfers, 2);
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test('a fresh request uses current Git state when the previous failure predates removal', async () => {
  const f = await fixture();
  try {
    f.deletion.removeWorktree = async () => { throw Object.assign(new Error('checkout busy'), { code: 'TASK_BACKGROUND_WORK_RUNNING' }); };
    f.deletion.inspectWorktree = async () => ({ status: 'available', repositoryId: 'repo', worktree: { worktreeId: 'tree', path: '/test/child', branchName: 'task/child', mergedIntoMain: true } });
    const first = await f.deletion.request('session:worker-delete', { idempotencyKey: 'client:first' }, localUser);
    await f.deletion.inFlight.get(first.operation.operationId);
    assert.equal((await f.deletion.getOperation(first.operation.operationId)).state, 'failed');
    let retried;
    const inspect = f.deletion.inspectWorktree;
    f.deletion.inspectWorktree = async () => {
      const plan = await inspect();
      plan.worktree.headOid = "now-merged";
      return plan;
    };
    f.deletion.removeWorktree = async ({target}) => { retried = target; return {removed:true}; };
    const retry = await f.deletion.request('session:worker-delete', { idempotencyKey: 'client:retry' }, localUser);
    assert.notEqual(retry.operation.operationId, first.operation.operationId);
    await f.deletion.inFlight.get(retry.operation.operationId);
    assert.equal(retried.headOid,"now-merged");
    assert.equal(retried.worktreeId,first.operation.input.target.worktreeId);
    assert.equal((await f.deletion.getOperation(retry.operation.operationId)).state, 'succeeded');
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("a replacement session is never stopped by a previous selection", async t => {
  const f=await fixture();
  t.after(async()=>{await f.store.close();await rm(f.directory,{recursive:true,force:true});});
  const {id}=attachProjection(f);
  const {selection}=await f.deletion.review(id,localUser);
  f.deletion.stopSession=assert.fail;
  await assert.rejects(f.deletion.request(id,{stopRunning:true,selection:{...selection,sessionIds:["session:previous"]}},localUser),
    {code:"TASK_DELETE_SCOPE_INVALID"});
  assert.equal(f.store.getWorkerSession(id).deletion_status,null);
});
