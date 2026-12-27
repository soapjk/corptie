import { prepareLegacySchemaFixture } from "./helpers/legacySchemaFixture.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { CollaborationCore } from "../src/collaboration/collaborationCore.mjs";
import { decodeTaskAssigneeId } from "../src/contracts/projectSessionStartCommand.mjs";

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "corptie-role-upgrade-"));
  const options = { dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json"),
    manageProcessEnvironment: false };
  let store;
  t.after(async () => { await store.close(); await rm(directory, { recursive: true, force: true }); });
  const restart = async () => {
    await store?.close();
    store = new CorptieStore(options);
    await store.initialize({ resolveDataPath: false });
    return store;
  };
  const initial = await restart();
  assert.deepEqual(initial.listRoles(), []);
  initial.db.run("ALTER TABLE agents ADD COLUMN agent_kind TEXT NOT NULL DEFAULT 'user'");
  initial.db.run("ALTER TABLE agents ADD COLUMN role TEXT NOT NULL DEFAULT 'agent'");
  initial.db.run("ALTER TABLE collaborator_registry ADD COLUMN role TEXT NOT NULL DEFAULT 'agent'");
  initial.db.run("DELETE FROM data_migrations WHERE migration_id='retire-assistant-role-type-v1'");
  const rewind = projectId => {
    prepareLegacySchemaFixture(initial.db);
    initial.db.run("PRAGMA user_version=40");
    if (projectId) {
      initial.db.run("INSERT INTO project_contributors(project_id,agent_id,is_primary,created_at) VALUES(?,'assistant',1,'then')", [projectId]);
    }
  };
  const legacy = initial.createAgent({ id: "assistant", name: "Renamed", description: "Managed by platform",
    workDir: directory, systemPrompt: "You are the built-in assistant", avatarPath: "/tmp/custom.png" });
  initial.db.run("UPDATE agents SET agent_kind='platformAssistant' WHERE agent_id='assistant'");
  return { initial, restart, legacy, rewind };
}

test("a previously protected role keeps its links, memory and the exact session grants through upgrade", async t => {
  const { initial, restart, legacy, rewind } = await fixture(t);
  initial.db.run(`INSERT INTO collaborator_registry (entry_type,entry_id,role,description,updated_at)
    VALUES ('agent','assistant','assistant','Integration',CURRENT_TIMESTAMP)`);
  const other = initial.createAgent({ name: legacy.name, systemPrompt: "User prompt" });
  const project = initial.createProject({ name: "Upgrade" });
  const task = initial.createWorkerSession({ title: "New_task", projectId: project.id, mainAgentId: legacy.agentId }, {}, { creationPending: true });
  initial.setWorkerSessionCreationState(task.id, "failed", "INVALID_AGENT_ID");
  const core = new CollaborationCore(initial);
  for (const id of ["session:allowed", "session:revoked", "session:ordinary"]) {
    initial.createSession({ id, title: id, agentId: legacy.agentId, sessionKind: "assistantChat" });
    initial.createLogicalSessionRoute({ logicalSessionId: "logical:" + id, legacySessionId: id,
      providerThreadId: "thread:" + id, providerSessionId: id, providerId: "codex-app-server",
      boundCwd: legacy.workDir, sessionName: id });
    core.bindSession({ agentId: legacy.agentId, sessionId: id });
    initial.db.run("UPDATE logical_sessions SET role_id=? WHERE legacy_session_id=?", [legacy.agentId,id]);
  }
  initial.grantSessionCapability("session:allowed", "platform.manage");
  initial.grantSessionCapability("session:revoked", "platform.manage");
  initial.revokeSessionCapability("session:revoked", "platform.manage");
  const memory = initial.createMemory({ ownerType: "agent", ownerId: legacy.agentId,
    kind: "fact", content: "Keep the word assistant unchanged", sourceType: "manual" });
  rewind(project.id);
  const store = await restart();
  assert.equal(store.getRole("assistant"), null);
  const role = store.listRoles().find(item => item.roleId !== other.agentId);
  const id = decodeTaskAssigneeId(role.roleId);
  assert.notEqual(id, other.agentId);
  assert.equal(role.name, legacy.name);
  assert.equal(store.getAgent(other.agentId).systemPrompt, "User prompt");
  assert.equal(role.workDir, legacy.workDir);
  assert.equal(role.avatarPath, legacy.avatarPath);
  assert.equal(role.systemPrompt, "");
  assert.equal(role.description, "");
  assert.equal("roleKind" in role, false);
  const directoryEntry = store.getCollaborator("agent", id);
  assert.equal(directoryEntry.description, "Integration");
  assert.equal("role" in directoryEntry, false);
  assert.ok(store.getProject(project.id));
  assert.equal(store.selectOne("SELECT count(*) n FROM sqlite_schema WHERE name='project_contributors'").n, 0);
  assert.equal(store.getWorkerSession(task.id).role_id, id);
  assert.equal(store.getWorkerSession(task.id).creation_state, "failed");
  assert.equal(store.getSession("session:allowed").agentId, id);
  assert.equal(store.selectOne("SELECT role_id FROM logical_sessions WHERE legacy_session_id='session:allowed'").role_id, id);
  assert.equal(store.selectOne("SELECT count(*) AS n FROM agent_sessions WHERE agent_id=?", [id]).n, 3);
  assert.equal(store.sessionHasCapability("session:allowed", "platform.manage"), true);
  for (const sid of ["session:revoked", "session:ordinary"]) assert.equal(store.sessionHasCapability(sid, "platform.manage"), false);
  assert.equal(store.selectOne("SELECT owner_id FROM memories WHERE id=?", [memory.id]).owner_id, id);
  assert.equal(store.getMemory(memory.id).content, memory.content);
  assert.deepEqual(store.selectAll("PRAGMA foreign_key_check"), []);
  assert.equal(store.selectAll("PRAGMA table_info(agents)").some(c => ["role","agent_kind"].includes(c.name)), false);
  store.updateRoleWithRegistrySkills(id, { systemPrompt: "New user prompt" }, []);
  const reopened = await restart();
  assert.equal(reopened.getRole(id).systemPrompt, "New user prompt");
  assert.equal(reopened.listRoles().length, 2);
  assert.equal(reopened.sessionHasCapability("session:revoked", "platform.manage"), false);
});

test("deleting the converted ordinary role never seeds a replacement", async t => {
  const { restart, rewind } = await fixture(t);
  rewind();
  const store = await restart();
  const [role] = store.listRoles();
  assert.match(role.roleId, /^agent:.+$/);
  assert.equal(store.deleteRole(role.roleId), true);
  assert.deepEqual((await restart()).listRoles(), []);
});

test("a failed conversion rolls the role, all references and the schema version back together", async t => {
  const { initial, legacy, rewind } = await fixture(t);
  const project = initial.createProject({ name: "Retry" });
  rewind(project.id);
  initial.db.run(`CREATE TRIGGER interrupt_role_upgrade BEFORE DELETE ON agents
    WHEN OLD.agent_id='assistant' BEGIN SELECT RAISE(ABORT,'interrupt upgrade'); END`);
  assert.throws(() => initial.migrate(), /interrupt upgrade/);
  assert.equal(initial.selectOne("PRAGMA user_version").user_version, 40);
  assert.equal(initial.selectOne("SELECT agent_kind FROM agents WHERE agent_id='assistant'").agent_kind, "platformAssistant");
  assert.deepEqual(initial.listRoles().map(role => role.roleId), [legacy.agentId]);
  assert.ok(initial.getProject(project.id));
  assert.equal(initial.selectOne("SELECT agent_id FROM project_contributors WHERE project_id=?", [project.id]).agent_id, legacy.agentId);
  initial.db.run("DROP TRIGGER interrupt_role_upgrade");
  assert.equal(initial.migrate(), true);
  assert.equal(initial.migrate(), false);
  const [role] = initial.listRoles();
  assert.match(role.roleId, /^agent:.+$/);
  assert.ok(initial.getProject(project.id));
  assert.deepEqual(initial.selectAll("PRAGMA foreign_key_check"), []);
});
