import assert from "node:assert/strict";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";

test("Session tombstone failure rolls back timeline deletion and retry prevents Provider resurrection", async () => {
  const store = new CorptieStore({ dbPath: ":memory:", configPath: "/unused-session-mutation-config", manageProcessEnvironment: false });
  try {
    await store.initialize({ resolveDataPath: false });
    const session = { id: "session:delete-retry", title: "Persisted", provider: "test", status: "idle" };
    store.upsertSession(session);
    store.upsertTimelineItemProjection(session.id, { id: "item:test", type: "agentMessage", text: "Preserve on rollback", createdAt: "2026-09-27T00:00:00.000Z" });
    const before = store.getSession(session.id);
    const items = store.getItems(session.id);
    const revision = store.stateRevision();
    let notifications = 0;
    store.setStateDirtyListener(() => { notifications += 1; });
    const run = store.db.run;
    const failure = new Error("injected tombstone failure");
    store.db.run = function (sql, ...args) {
      if (sql.includes("SET deleted_at = ?")) throw failure;
      return run.call(this, sql, ...args);
    };
    try {
      assert.throws(() => store.deleteSession(session.id), error => error === failure);
    } finally {
      store.db.run = run;
    }
    assert.deepEqual(store.getSession(session.id), before);
    assert.deepEqual(store.getItems(session.id), items);
    assert.equal(store.stateRevision(), revision);
    assert.equal(notifications, 0);
    assert.equal(store.deleteSession(session.id), true);
    assert.equal(notifications, 1);
    assert.equal(store.getSession(session.id), null);
    assert.deepEqual(store.getItems(session.id), []);
    const deletedRevision = store.stateRevision();
    assert.equal(store.upsertSession(session), false);
    assert.equal(store.deleteSession(session.id), false);
    assert.equal(store.stateRevision(), deletedRevision);
    assert.equal(notifications, 1);
    assert.deepEqual(store.selectAll("PRAGMA foreign_key_check"), []);
  } finally {
    await store.close();
  }
});

test("chat refresh keeps public links and cannot adopt a worker reservation or resurrect a retired route", async t => {
  const store=new CorptieStore({dbPath:":memory:",configPath:"/unused-chat",manageProcessEnvironment:false});
  t.after(()=>store.close());
  await store.initialize({resolveDataPath:false});
  const agent=store.createAgent({name:"Chat"});
  const project=store.createProject({name:"Chat",contributorAgentIds:[agent.agentId]});
  const worker=store.createWorkerSession({title:"Worker",projectId:project.id});
  assert.throws(()=>store.createSession({id:worker.id,sessionKind:"assistantChat"}), {code:"SESSION_BINDING_CHANGED"});
  for (const kind of ["assistantChat","projectChat"]) {
    const id="public:"+kind, logicalSessionId="session:"+kind;
    const input = {id,title:kind,sessionKind:kind,provider:"test",status:"idle",
      projectId:kind==="projectChat" ? project.id : null};
    store.upsertSession(input);
    store.createLogicalSessionRoute({logicalSessionId,legacySessionId:id,providerThreadId:"native:"+kind,
      providerId:"test",boundCwd:"/chat",sessionKind:kind,projectId:input.projectId});
    assert.equal(store.getWorkerSession(logicalSessionId),null);
    assert.equal(store.getSessionOwnership(logicalSessionId).workerSessionId,null);
    assert.throws(()=>store.bindSessionToWorkerSession(id,worker.id,project.id),{code:"SESSION_BINDING_CHANGED"});
    assert.throws(()=>store.upsertSession({...input,workerSessionId:worker.id}),{code:"SESSION_BINDING_CHANGED"});
    store.renameSession(id,"Renamed_"+kind);
    store.pinSession(id,true);
    if (kind==="assistantChat") store.archiveSession(id,true);
    store.upsertSession({...input,status:"complete",archived:false,pinned:false});
    const fresh=store.getSession(id);
    assert.equal(fresh.id,id);
    assert.equal(fresh.logicalSessionId,logicalSessionId);
    assert.equal(fresh.workerSessionId,null);
    assert.equal(fresh.title,"Renamed_"+kind);
    assert.equal(fresh.pinned,true);
    assert.equal(fresh.archived,kind==="assistantChat");
    assert.equal(fresh.external.threadId,"native:"+kind);
    if (kind==="projectChat") assert.equal(store.getProjectChatSession(project.id).id,id);
    assert.equal(store.deleteSession(id),true);
    assert.equal(store.getLogicalSession(logicalSessionId),null);
    assert.equal(store.getProviderThreadBinding("native:"+kind).state,"invalid");
    assert.equal(store.upsertSession(input),false);
  }
  assert.equal(store.getWorkerSession(worker.id).legacy_session_id,null);
  assert.deepEqual(store.sessionAssociationIssues(),[]);
});
