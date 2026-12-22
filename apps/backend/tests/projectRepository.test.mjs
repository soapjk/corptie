import assert from "node:assert/strict";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";

test("Project and contributor replacement roll back together and retain WorkerSession assignment scope", async () => {
  const store = new CorptieStore({ dbPath: ":memory:", configPath: "/unused-project-config", manageProcessEnvironment: false });
  try {
    await store.initialize({ resolveDataPath: false });
    for (const id of ["agent:one", "agent:two"]) {
      store.createAgent({ id, name: id, role: "independentContributor" });
    }
    const project = store.createProject({ name: "Original", contributorAgentIds: ["agent:one"] });
    assert.match(project.id, /^project:/);
    const revision = store.stateRevision();
    let notifications = 0;
    store.setStateDirtyListener(() => { notifications += 1; });
    const original = store.db.run;
    const failure = new Error("injected contributor failure");
    store.db.run = function (sql, ...args) {
      if (sql.includes("INSERT INTO project_contributors")) throw failure;
      return original.call(this, sql, ...args);
    };
    try {
      assert.throws(() => store.updateProject(project.id, { name: "Changed", contributorAgentIds: ["agent:two"] }), error => error === failure);
    } finally {
      store.db.run = original;
    }
    assert.deepEqual(store.getProject(project.id), project);
    assert.equal(store.stateRevision(), revision);
    assert.equal(notifications, 0);
    const updated = store.updateProject(project.id, { name: "Changed", contributorAgentIds: ["agent:one", "agent:two"], primaryAgentId: "agent:two" });
    assert.equal(updated.primaryAgentId, "agent:two");
    assert.equal(notifications, 1);
    store.createWorkerSession({ id: "session:test", projectId: project.id, title: "Assigned", mainAgentId: "agent:one" });
    assert.throws(() => store.updateProject(project.id, { contributorAgentIds: ["agent:two"] }), { code: "PROJECT_SCOPE_CONFLICT" });
    assert.deepEqual(store.getProject(project.id), updated);
    assert.deepEqual(store.selectAll("PRAGMA foreign_key_check"), []);
  } finally {
    await store.close();
  }
});
