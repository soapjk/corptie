import assert from "node:assert/strict";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";

test("WorkerSession origin and revision writes retain shared transaction rollback and notification boundaries", async () => {
  const store = new CorptieStore({ dbPath: ":memory:", configPath: "/unused-worker-config", manageProcessEnvironment: false });
  try {
    await store.initialize({ resolveDataPath: false });
    const agent = store.createAgent({ name: "Worker", role: "independentContributor" });
    const project = store.createProject({ name: "WorkerSession_repository", contributorAgentIds: [agent.agentId] });
    let notifications = 0;
    store.setStateDirtyListener(() => { notifications += 1; });
    const failure = new Error("injected WorkerSession persistence failure");
    const run = store.db.run;
    const failOn = (pattern) => {
      store.db.run = function (sql, ...args) {
        if (sql.includes(pattern)) throw failure;
        return run.call(this, sql, ...args);
      };
    };
    const initialRevision = store.stateRevision();
    failOn("INSERT INTO session_creation_origins");
    try {
      assert.throws(() => store.createWorkerSession({ id: "session:retry", projectId: project.id, title: "Original" }), error => error === failure);
    } finally {
      store.db.run = run;
    }
    assert.equal(store.getWorkerSession("session:retry"), null);
    assert.equal(store.getWorkerSessionCreationOrigin("session:retry"), null);
    assert.equal(store.stateRevision(), initialRevision);
    assert.equal(notifications, 0);
    const workerSession = store.createWorkerSession({ id: "session:retry", projectId: project.id, title: "Original" }, { originType: "direct_user" });
    assert.equal(store.getWorkerSessionCreationOrigin(workerSession.id).originType, "direct_user");
    store.createSession({ workerSessionId: workerSession.id, projectId: project.id, agentId: agent.agentId,
      title: "Revision", provider: "test", status: "idle" });
    const before = store.getWorkerSession(workerSession.id);
    const revision = store.stateRevision();
    notifications = 0;
    const input = { expectedRevision: 1, createdBySessionId: workerSession.id, next: { title: "Revised" } };
    failOn("UPDATE logical_sessions SET current_snapshot_id");
    try {
      assert.throws(() => store.reviseWorkerSession(workerSession.id, input), error => error === failure);
    } finally {
      store.db.run = run;
    }
    assert.deepEqual(store.getWorkerSession(workerSession.id), before);
    assert.deepEqual(store.listWorkerSessionSnapshots(workerSession.id), []);
    assert.equal(store.stateRevision(), revision);
    assert.equal(notifications, 0);
    const result = store.reviseWorkerSession(workerSession.id, input);
    assert.equal(result.workerSession.revision, 2);
    assert.equal(result.snapshot.title, "Original");
    assert.equal("priority" in result.workerSession, false);
    assert.equal("priority" in result.snapshot, false);
    assert.equal(result.snapshot.workerSessionId, workerSession.id);
    assert.equal(store.getSession(workerSession.id).title, "Revised");
    assert.equal(notifications, 1);
    assert.deepEqual(store.selectAll("PRAGMA foreign_key_check"), []);
  } finally {
    await store.close();
  }
});

test("a worker reservation is the only business identity before and after startup", async t => {
  const store = new CorptieStore({ dbPath:":memory:", configPath:"/unused-worker-config", manageProcessEnvironment:false });
  t.after(() => store.close());
  await store.initialize({resolveDataPath:false});
  const agent = store.createAgent({name:"Worker"});
  const project = store.createProject({name:"Ownership", contributorAgentIds:[agent.agentId]});
  const parent = store.createWorkerSession({projectId:project.id, title:"Root"});
  assert.match(parent.id, /^session:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u);
  const input = {id:"session:create:fixed", title:"Initial", projectId:project.id,
    mainAgentId:agent.agentId, parentWorkerSessionId:parent.id, autoTitleEnabled:false};
  const origin = {originType:"session",creatorSessionId:parent.id,creationContextWorkerSessionId:parent.id};
  const worker = store.createWorkerSession(input, origin, {creationPending:true});
  assert.equal(worker.id, input.id);
  assert.equal(worker.logical_session_id, input.id);
  assert.equal(worker.legacy_session_id, null);
  assert.equal(worker.session_kind, "worker");
  assert.equal(worker.parent_logical_session_id, parent.id);
  assert.equal(worker.role_id, agent.agentId);
  assert.equal(worker.auto_title_enabled, 0);
  assert.equal(worker.title, "Initial");
  assert.equal(worker.creation_state, "pending");
  assert.equal(store.getWorkerSessionCreationOrigin(worker.id).creationContextWorkerSessionId, parent.id);
  assert.equal(store.getSession(worker.id), null);
  assert.deepEqual(store.listWorkerSessionsByProject(project.id).map(row=>row.id),[parent.id]);
  assert.throws(()=>store.setWorkerSessionCreationState(worker.id,"ready"),{code:"TASK_SESSION_BINDING_INCOMPLETE"});
  assert.equal("priority" in worker, false);
  assert.throws(()=>store.createWorkerSession({...input,id:"session:old",priority:"medium"}),{code:"UNKNOWN_FIELD"});
  assert.throws(()=>store.updateWorkerSession(worker.id,{title:"Ignored",priority:"urgent"}),{code:"UNKNOWN_PATCH_FIELD"});
  const renamed = store.updateWorkerSession(worker.id,{title:"Published"});
  assert.equal(renamed.ownership_revision,worker.ownership_revision+1);
  const projection = store.createSession({workerSessionId:worker.id,projectId:project.id,agentId:agent.agentId,
    title:"Ignored",provider:"test",status:"idle"});
  assert.equal(projection.id,worker.id);
  assert.equal(projection.logicalSessionId,worker.id);
  assert.equal(projection.workerSessionId,worker.id);
  assert.equal(projection.title,"Published");
  assert.equal(store.setWorkerSessionCreationState(worker.id,"ready").legacy_session_id,worker.id);
  assert.deepEqual(store.listWorkerSessionPage({projectId:project.id,query:"Published"}).items.map(row=>row.id),[worker.id]);
  assert.equal(store.selectOne("SELECT count(*) AS n FROM logical_sessions WHERE project_id=?",[project.id]).n,2);
  assert.throws(()=>store.updateWorkerSession(worker.id,{lifecycleState:"done"}),{code:"TASK_COMPLETION_INTENT_REQUIRED"});
  assert.throws(()=>store.createWorkerSession({...input,id:"task:invalid"}),{code:"INVALID_SESSION_ID"});
  assert.throws(()=>store.createWorkerSession({...input,parentWorkerSessionId:"task:old"}),{code:"TASK_PARENT_INVALID"});
  assert.deepEqual(store.selectAll("PRAGMA foreign_key_check"),[]);
});

test("a pending startup cannot be published while the Provider binding is outstanding", async t => {
  const store = new CorptieStore({dbPath:":memory:",configPath:"/unused-reservation-config",manageProcessEnvironment:false});
  t.after(()=>store.close());
  await store.initialize({resolveDataPath:false});
  const agent=store.createAgent({name:"Startup"});
  const project=store.createProject({name:"Startup",contributorAgentIds:[agent.agentId]});
  const worker=store.createWorkerSession({projectId:project.id,title:"Wait"}, {}, {creationPending:true});
  const pending=store.createSession({projectId:project.id,workerSessionId:worker.id,status:"blocked",
    provider:"test",raw:{awaitingStartupBinding:true}});
  assert.equal(pending.external.threadId,null);
  store.upsertSession(pending);
  assert.equal(store.getSession(pending.id).awaitingStartupBinding,true);
  assert.throws(()=>store.setWorkerSessionCreationState(worker.id,"ready"),{code:"TASK_SESSION_BINDING_INCOMPLETE"});
  const failure=store.setWorkerSessionCreationState(worker.id,"failed","START_FAILED");
  assert.equal(failure.creation_error_code,"START_FAILED");
  assert.equal(failure.legacy_session_id,worker.id);
  assert.deepEqual(store.listWorkerSessions(),[]);
});
