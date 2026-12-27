import assert from "node:assert/strict";
import test from "node:test";
import { v48, addWorker, upgrade } from "./helpers/sessionIdentityFixture.mjs";
import { loadMigrationSteps } from "../src/store/migrations/runVersionedMigrations.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

test("Project updates roll back atomically without a role scope", async () => {
  const store = new CorptieStore({ dbPath: ":memory:", configPath: "/unused-project-config", manageProcessEnvironment: false });
  try {
    await store.initialize({ resolveDataPath: false });
    for (const id of ["agent:one", "agent:two"]) {
      store.createAgent({ id, name: id, role: "independentContributor" });
    }
    const project = store.createProject({ name: "Original" });
    assert.match(project.id, /^project:/);
    const revision = store.stateRevision();
    let notifications = 0;
    store.setStateDirtyListener(() => { notifications += 1; });
    const original = store.db.run;
    const failure = new Error("injected update failure");
    store.db.run = function (sql, ...args) {
      if (sql.includes("UPDATE projects SET")) throw failure;
      return original.call(this, sql, ...args);
    };
    try {
      assert.throws(() => store.updateProject(project.id, { name: "Changed" }), error => error === failure);
    } finally {
      store.db.run = original;
    }
    assert.deepEqual(store.getProject(project.id), project);
    assert.equal(store.stateRevision(), revision);
    assert.equal(notifications, 0);
    const updated = store.updateProject(project.id, { name: "Changed" });
    assert.equal(updated.name, "Changed");
    assert.equal(notifications, 1);
    store.createWorkerSession({ id: "session:test", projectId: project.id, title: "Assigned", mainAgentId: "agent:one" });
    assert.equal(store.deleteAgent("agent:two"), true);
    assert.deepEqual(store.getProject(project.id), updated);
    assert.equal(store.getWorkerSession("session:test").role_id, "agent:one");
    assert.deepEqual(store.selectAll("PRAGMA foreign_key_check"), []);
  } finally {
    await store.close();
  }
});

test("v59 removes project bindings and their stale warnings, keeping assigned roles and automation", async t => {
  const db = await v48(t);
  db.run("INSERT INTO project_contributors(project_id,agent_id,is_primary,created_at) VALUES('p','agent:2',1,'then')");
  db.run("INSERT INTO tasks(id,project_id,main_agent_id,created_at,updated_at) VALUES('retired','p','agent:1','then','now')");
  addWorker(db, "retired", "provider:old", "session:old", "Migrated");
  upgrade(db, loadMigrationSteps().filter(step => step.version <= 58));
  db.run(`UPDATE projects SET auto_cleanup_sessions=1,automation_revision=3 WHERE id='p';
    INSERT INTO project_session_association_audit(audit_id,entity_type,entity_id,field,status,reason,first_audited_at,last_audited_at)
    VALUES ('binding','workerSession','session:old','mainAgentId','unresolved','agent_outside_project_scope','then','now'),
      ('other','project','p','workspaceId','unresolved','workspace_not_found','then','now');`);
  const snapshot = () => ({
    project: db.get("SELECT * FROM projects WHERE id='p'"),
    roles: db.all("SELECT * FROM agents ORDER BY agent_id"),
    session: db.get("SELECT * FROM logical_sessions WHERE logical_session_id='session:old'")
  });
  const before = snapshot();
  assert.equal(before.session.role_id, "agent:1");
  assert.equal(before.roles.length, 2);
  assert.equal(before.project.automation_revision, 3);
  assert.equal(upgrade(db), true);
  assert.deepEqual(snapshot(), before);
  assert.equal(db.get("SELECT count(*) n FROM sqlite_schema WHERE tbl_name='project_contributors'").n, 0);
  assert.deepEqual(db.all("SELECT audit_id FROM project_session_association_audit WHERE audit_id IN ('binding','other')").map(r => r.audit_id), ["other"]);
  assert.deepEqual(db.all("PRAGMA foreign_key_check"), []);
  assert.equal(upgrade(db), false);
});
