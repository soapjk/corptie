import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { AGENT_PROVIDER_CAPABILITIES } from "../src/agent-provider/contracts.mjs";
import { SessionForkService } from "../src/application/sessionForkService.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";

async function fixture(t, { forkWhileBusy = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), "corptie-session-fork-"));
  const store = new CorptieStore({ dbPath: join(root, "db.sqlite"), configPath: join(root, "config.json") });
  await store.initialize();
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  const agent = store.createAgent({ id: "agent:test", name: "Test", role: "independentContributor" });
  function session(id, kind = "assistantChat") {
    store.createSession({ id, title: id, provider: "test", agentId: agent.agentId, sessionKind: kind, cwd: root, status: "complete" });
    store.createLogicalSessionRoute({ logicalSessionId: `logical:${id}`, legacySessionId: id,
      providerThreadId: id, providerSessionId: id, providerId: "test", boundCwd: root, sessionName: id });
    return store.getSession(id);
  }
  const source = session("source");
  const binding = store.getLogicalSessionByLegacySessionId(source.id).activeBinding;
  for (const [id, turnId, type, text] of [["u1", "t1", "userMessage", "one"], ["a1", "t1", "agentMessage", "first"],
    ["u2", "t2", "userMessage", "two"], ["a2", "t2", "agentMessage", "later"]]) {
    store.upsertTimelineItemProjection(source.id, { id, turnId, type, text, turnStatus: "completed",
      bindingId: binding.bindingId, status: "completed", createdAt: "2026-09-01T00:00:00Z" });
  }
  let creates = 0;
  const service = new SessionForkService({ store:projectWorkspaceTestStore(store), registry: {
    requireCapability() {},
    supports: (_providerId, capability) => capability === AGENT_PROVIDER_CAPABILITIES.SESSION_FORK_WHILE_BUSY && forkWhileBusy,
    get: () => ({ descriptor: { displayName: "Test" } })
  },
    sessionService: { referenceFor: async id => ({ sessionId: id, logicalSessionId: `logical:${id}`,
      routingVersion: store.getLogicalSessionByLegacySessionId(id).routingVersion,
      bindingId: store.getLogicalSessionByLegacySessionId(id).activeBinding.bindingId, providerId: "test", providerSessionId: id }) },
    projectService: new ProjectApplicationService({ store:projectWorkspaceTestStore(store) }), startProjectSession: async () => { throw new Error("Unexpected Task creation"); },
    createChat: async () => { creates++; return session("target"); } });
  const input = { requestId: "request-12345678", itemId: "a1", sourceBindingId: binding.bindingId, title: "测试分支" };
  return { store, service, input, session, creates: () => creates };
}
test("Chat fork is idempotent and includes only the selected completed turn", async t => {
  const { store, service, input, creates } = await fixture(t);
  const [a, b] = await Promise.all([service.create("source", input), service.create("source", input)]);
  assert.equal(a.session.id, b.session.id); assert.equal(creates(), 1); assert.equal(a.taskId, null);
  assert.deepEqual(store.getItems("target").map(item => item.text).sort(), ["first", "one"]);
  assert.equal(store.getItems("source").length, 4);
  // The copied items must not be the only claim about their Turn: a fork that
  // drops Turns leaves every copy reporting the source's status forever.
  assert.deepEqual(
    store.selectAll("SELECT turn_id, execution_status FROM session_turns WHERE session_id = 'target'"),
    [{ turn_id: "t1", execution_status: "completed" }]
  );
  assert.equal((await service.create("source", input)).session.id, "target");
  await assert.rejects(service.create("source", { ...input, title: "另一个分支" }), { code: "FORK_IDEMPOTENCY_CONFLICT" });
});
test("fork rejects stale binding and pending turns before allocating", async t => {
  const { store, service, input, creates } = await fixture(t);
  await assert.rejects(service.create("source", { ...input, sourceBindingId: "stale" }), { code: "FORK_SOURCE_CHANGED" });
  store.db.run("UPDATE session_items SET turn_status='running' WHERE id='a1'");
  await assert.rejects(service.create("source", input), { code: "FORK_POINT_UNAVAILABLE" });
  assert.equal(creates(), 0);
});
test("a running source can fork an older completed turn without copying the active turn", async t => {
  const { store, service, input, creates } = await fixture(t);
  store.db.run("UPDATE sessions SET status='running' WHERE id='source'");
  store.db.run("UPDATE session_items SET turn_status='running' WHERE turn_id='t2'");
  assert.equal((await service.preview("source", "a1")).turnId, "t1");
  const result = await service.create("source", input);
  assert.equal(result.session.id, "target");
  assert.equal(creates(), 1);
  assert.deepEqual(store.getItems("target").map(item => item.text).sort(), ["first", "one"]);
  await assert.rejects(service.preview("source", "a2"), { code: "FORK_POINT_UNAVAILABLE" });
});
test("a Provider without parallel fork support still waits for the source turn", async t => {
  const { store, service, input, creates } = await fixture(t, { forkWhileBusy: false });
  store.db.run("UPDATE sessions SET status='running' WHERE id='source'");
  await assert.rejects(service.preview("source", "a1"), { code: "FORK_SOURCE_BUSY" });
  await assert.rejects(service.create("source", input), { code: "FORK_SOURCE_BUSY" });
  assert.equal(creates(), 0);
});
test("fork preview identifies the exact source turn and validates Task priority", async t => {
  const { service, input } = await fixture(t);
  const preview = await service.preview("source", "a1");
  assert.equal(preview.sourceSessionTitle, "source");
  assert.equal(preview.sourceTurnNumber, 1);
  assert.equal(preview.sourceExcerpt, "first");
  assert.equal(preview.priority, "medium");
  await assert.rejects(service.create("source", { ...input, priority: "immediate" }), { code: "INVALID_FORK_INPUT" });
});
test("Project Chat cannot fork", async t => {
  const { store, service, input, creates } = await fixture(t);
  const project = store.createProject({name:"ProjectChat",contributorAgentIds:["agent:test"]});
  store.bindSessionToProject("source", project.id);
  await assert.rejects(service.create("source", input), { code: "FORK_KIND_UNSUPPORTED" });
  assert.equal(creates(), 0);
});

test("Task fork retains Project and Agent, applies confirmed fields, and never dispatches a turn", async t => {
  const { store, service, input, session, creates } = await fixture(t);
  const root = store.getLogicalSessionByLegacySessionId("source").activeBinding.boundCwd;
  const workspace = store.createWorkspace({kind: "linkedLocal", ownership: "userManaged", rootPath: root, canonicalRootPath:root});
  const project = (await service.projectService.createProject({ name: "项目", workspaceId: workspace.workspaceId, contributorAgentIds: ["agent:test"] }));
  const parent = (await service.projectService.createTask({ projectId: project.id, title: "原任务", mainAgentId: "agent:test"}));
  store.bindSessionToTask("source", parent.id, project.id);
  const now = new Date().toISOString();
  store.db.run("INSERT INTO git_repositories(repository_id,workspace_id,common_git_dir,discovered_at,last_validated_at) VALUES(?,?,?,?,?)",
    ["repo:test",workspace.workspaceId,join(root,".git"),now,now]);
  service.startProjectSession = async command => {
    assert.equal(command.dispatchInitialTurn, false);
    assert.equal(command.providerId, "test");
    assert.equal(command.assigneeAgentId, "agent:test");
    assert.equal((await service.contextForTask(command.taskId)).session.id, "source");
    session("child");
    store.bindSessionToTask("child", command.taskId, project.id);
    return { status: "ready", session: store.getSession("child") };
  };
  const result = await service.create("source", { ...input,
     priority: "high" });
  const child = store.getTask(result.taskId);
  assert.notEqual(child.id, parent.id);
  assert.equal(child.project_id, project.id);
  assert.equal(Object.hasOwn(child, "description"), false);
  assert.equal(Object.hasOwn(child, "acceptance_criteria"), false);
  assert.equal(Object.hasOwn(child, "verification_criteria"), false);
  assert.equal(child.priority, "high");
  assert.equal(result.session.sessionKind, "worker");
  assert.equal(creates(), 0);
  assert.equal(Object.hasOwn(store.getTask(parent.id), "description"), false);
});

test("finalization retries retain the same target and do not duplicate history or audit events", async t => {
  const { store, service, input, creates } = await fixture(t);
  await service.create("source", input);
  store.db.run("UPDATE session_fork_operations SET state='finalizing' WHERE request_id=?", [input.requestId]);
  (await assert.rejects(async () => (await service.assertCanDispatch("target")), { code: "FORK_NOT_READY" }));
  let copies = 0;
  const copy = service.copyTimeline.bind(service);
  service.copyTimeline = async (...args) => { copies++; return copy(...args); };
  await Promise.all([service.create("source", input), service.create("source", input)]);
  assert.equal(copies, 1);
  assert.equal(creates(), 1);
  assert.equal(store.getItems("target").length, 2);
  assert.equal(store.selectOne("SELECT COUNT(*) AS n FROM session_events WHERE event_id=?", ["fork:target"]).n, 1);
  assert.equal(store.selectOne("SELECT COUNT(*) AS n FROM session_items WHERE session_id='target' AND logical_session_id='logical:target'").n, 2);
  (await service.assertCanDispatch("target"));
});
