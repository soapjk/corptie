import assert from "node:assert/strict";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";

test("binding a Session and WorkerSession rolls back both projections before a successful retry", async () => {
  const store = new CorptieStore({ dbPath: ":memory:", configPath: "/unused-association-config", manageProcessEnvironment: false });
  try {
    await store.initialize({ resolveDataPath: false });
    const agent = store.createAgent({ name: "Worker" });
    const project = store.createProject({ name: "Project" });
    const workerSession = store.createWorkerSession({ title: "WorkerSession", projectId: project.id });
    // An unbound projection adopted for the reservation must have its public ID.
    store.db.run("INSERT INTO sessions(id,title,agent,agent_id,provider,status,created_at,updated_at) VALUES(?,'Unbound','Worker',?,'test','idle','then','now')",
      [workerSession.id, agent.agentId]);
    const session = store.getSession(workerSession.id);
    const revision = store.stateRevision();
    let notifications = 0;
    store.setStateDirtyListener(() => { notifications += 1; });
    const failure = new Error("injected WorkerSession binding failure");
    const run = store.db.run;
    store.db.run = function (sql, ...args) {
      if (sql.includes("UPDATE sessions SET project_id=?")) throw failure;
      return run.call(this, sql, ...args);
    };
    try {
      assert.throws(() => store.bindSessionToWorkerSession(session.id, workerSession.id, project.id), error => error === failure);
    } finally {
      store.db.run = run;
    }
    assert.deepEqual(store.getSession(session.id), session);
    assert.deepEqual(store.getWorkerSession(workerSession.id), workerSession);
    assert.equal(store.stateRevision(), revision);
    assert.equal(notifications, 0);
    assert.equal(store.bindSessionToWorkerSession(session.id, workerSession.id, project.id).workerSessionId, workerSession.id);
    assert.equal(store.getWorkerSession(workerSession.id).legacy_session_id, session.id);
    assert.equal(notifications, 1);
    assert.deepEqual(store.sessionAssociationIssues(), []);
    assert.deepEqual(store.selectAll("PRAGMA foreign_key_check"), []);
  } finally {
    await store.close();
  }
});

test("reservation scope is immutable across projection creation, refresh and explicit rebinding", async t => {
  const store = new CorptieStore({dbPath:":memory:",configPath:"/unused-scope-config",manageProcessEnvironment:false});
  t.after(()=>store.close());
  await store.initialize({resolveDataPath:false});
  const agent = store.createAgent({name:"Owner"});
  const otherAgent = store.createAgent({name:"Other"});
  const project = store.createProject({name:"Project"});
  const other = store.createProject({name:"Other"});
  const input = {title:"Reserved",projectId:project.id,mainAgentId:agent.agentId};
  const parent = store.createWorkerSession(input);
  const worker = store.createWorkerSession({...input,title:"Child",parentWorkerSessionId:parent.id});
  const binding = {workerSessionId:worker.id,projectId:project.id,agentId:agent.agentId,
    id:worker.id,sessionKind:"worker",title:"Provider",status:"idle",provider:"test"};
  for (const bad of [
    {projectId:other.id}, {agentId:otherAgent.agentId}, {parentWorkerSessionId:null},
    {parentLogicalSessionId:worker.id}, {logicalSessionId:parent.id}, {id:parent.id}, {sessionKind:"projectChat"}
  ]) {
    const code=bad.projectId ? "SESSION_TASK_PROJECT_MISMATCH" : "SESSION_BINDING_CHANGED";
    assert.throws(()=>store.createSession({...binding,...bad}),{code});
    assert.throws(()=>store.upsertSession({...binding,...bad}),{code});
    assert.equal(store.getWorkerSession(worker.id).legacy_session_id,null);
    assert.equal(store.getSession(binding.id),null);
  }
  const session=store.createSession(binding);
  assert.equal(session.workerSessionId,worker.id);
  assert.equal(session.id,binding.id);
  assert.equal(session.parentLogicalSessionId,parent.id);
  assert.equal(store.getWorkerSessionBySessionId(session.id).id,worker.id);
  assert.equal(store.getWorkerSession(session.id).id,worker.id);
  assert.throws(()=>store.bindSessionToWorkerSession(session.id,parent.id,project.id),{code:"SESSION_BINDING_CHANGED"});
  assert.throws(()=>store.setSessionKind(session.id,"assistantChat"),{code:"SESSION_BINDING_CHANGED"});
  assert.throws(()=>store.bindSessionToProject(session.id,project.id),{code:"SESSION_BINDING_CHANGED"});
  for (const patch of [{workerSessionId:parent.id},{agentId:otherAgent.agentId},{projectId:other.id},
    {parentWorkerSessionId:null},{parentLogicalSessionId:worker.id},{id:"public:other"}]) {
    assert.throws(()=>store.upsertSession({...binding,...patch}),{code:"SESSION_BINDING_CHANGED"});
  }
  assert.deepEqual(store.sessionAssociationIssues(),[]);
  assert.equal(store.getWorkerSession(parent.id).legacy_session_id,null);
  assert.equal(store.getWorkerSession(worker.id).legacy_session_id,binding.id);
  assert.deepEqual(store.selectAll("PRAGMA foreign_key_check"),[]);
});

test("a chat with history stays private even before its first Provider route", async t => {
  const store = new CorptieStore({dbPath:":memory:", configPath:"/unused-chat-ownership", manageProcessEnvironment:false});
  t.after(() => store.close());
  await store.initialize({resolveDataPath:false});
  const agent = store.createAgent({name:"Owner"});
  const project = store.createProject({name:"Project"});
  const worker = store.createWorkerSession({title:"Reserved", projectId:project.id});
  const chat = store.createSession({id:"session:chat", sessionKind:"assistantChat", title:"Private", provider:"test"});
  store.upsertTimelineItemProjection(chat.id, {id:"item:private", type:"agentMessage",
    text:"Chat only", createdAt:"2026-10-01T00:00:00.000Z"});
  assert.throws(() => store.bindSessionToWorkerSession(chat.id,worker.id,project.id), {code:"SESSION_BINDING_CHANGED"});
  assert.equal(store.getSession(chat.id).sessionKind,"assistantChat");
  assert.equal(store.getSession(chat.id).workerSessionId,null);
  assert.equal(store.getItems(chat.id).length,1);
  assert.equal(store.getWorkerSession(worker.id).legacy_session_id,null);
});
