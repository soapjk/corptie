import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { AGENT_PROVIDER_CAPABILITIES } from "../src/agent-provider/contracts.mjs";
import { SessionForkService } from "../src/application/sessionForkService.mjs";
import { DESKTOP_TASK_CREATOR } from "../src/contracts/projectSessionStartCommand.mjs";

const desktop = { actorId: DESKTOP_TASK_CREATOR };

async function fixture(t, { forkWhileBusy = true, projectChat = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "corptie-session-fork-"));
  const store = new CorptieStore({ dbPath: join(root, "db.sqlite"), configPath: join(root, "config.json") });
  await store.initialize();
  t.after(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  const agent = store.createAgent({ id: "agent:test", name: "Test", role: "independentContributor" });
  function session(id, kind = "assistantChat", projectId = null) {
    store.createSession({ id, title: id, provider: "test", agentId: agent.agentId, sessionKind: kind, projectId, cwd: root, status: "complete" });
    store.createLogicalSessionRoute({ logicalSessionId: `logical:${id}`, legacySessionId: id,
      providerThreadId: id, providerSessionId: id, providerId: "test", boundCwd: root, sessionName: id });
    return store.getSession(id);
  }
  const project = projectChat && store.createProject({ name: "ProjectChat", contributorAgentIds: [agent.agentId] });
  const source = projectChat ? session("source", "projectChat", project.id) : session("source");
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
    startProjectSession: async () => { throw new Error("Unexpected Task creation"); },
    createChat: async ({ input }) => {
      creates++;
      const target = session("target");
      await service.recordTarget(input.requestId, target.id);
      return target;
    } });
  const input = { requestId: "request-12345678", itemId: "a1", sourceBindingId: binding.bindingId, title: "测试分支" };
  return { root, store, service, input, session, creates: () => creates };
}
test("Chat fork is idempotent and includes only the selected completed turn", async t => {
  const { store, service, input, creates } = await fixture(t);
  const events = [];
  service.onChanged = type => {
    assert.equal(store.getItems("target").length, 2);
    events.push(type);
  };
  const [a, b] = await Promise.all([service.create("source", input, desktop), service.create("source", input, desktop)]);
  assert.equal(a.session.id, b.session.id); assert.equal(creates(), 1); assert.equal(a.workerSessionId, null);
  assert.deepEqual(store.getItems("target").map(item => item.text).sort(), ["first", "one"]);
  assert.equal(store.getItems("source").length, 4);
  // The copied items must not be the only claim about their Turn: a fork that
  // drops Turns leaves every copy reporting the source's status forever.
  assert.deepEqual(
    store.selectAll("SELECT turn_id, execution_status FROM session_turns WHERE session_id = 'target'"),
    [{ turn_id: "t1", execution_status: "completed" }]
  );
  assert.equal((await service.create("source", input, desktop)).session.id, "target");
  assert.deepEqual(events, ["SessionStarted", "SessionForked"]);
  assert.equal(store.listSessionPage({ sessionId: "target" }).items[0].id, "target");
  await assert.rejects(service.create("source", { ...input, title: "另一个分支" }, desktop), { code: "FORK_IDEMPOTENCY_CONFLICT" });
});
test("fork rejects stale binding and pending turns before allocating", async t => {
  const { store, service, input, creates } = await fixture(t);
  await assert.rejects(service.create("source", { ...input, sourceBindingId: "stale" }, desktop), { code: "FORK_SOURCE_CHANGED" });
  store.db.run("UPDATE session_items SET turn_status='running' WHERE id='a1'");
  await assert.rejects(service.create("source", input, desktop), { code: "FORK_POINT_UNAVAILABLE" });
  assert.equal(creates(), 0);
});
test("a running source can fork an older completed turn without copying the active turn", async t => {
  const { store, service, input, creates } = await fixture(t);
  store.db.run("UPDATE sessions SET status='running' WHERE id='source'");
  store.db.run("UPDATE session_items SET turn_status='running' WHERE turn_id='t2'");
  assert.equal((await service.preview("source", "a1", desktop)).turnId, "t1");
  const result = await service.create("source", input, desktop);
  assert.equal(result.session.id, "target");
  assert.equal(creates(), 1);
  assert.deepEqual(store.getItems("target").map(item => item.text).sort(), ["first", "one"]);
  await assert.rejects(service.preview("source", "a2", desktop), { code: "FORK_POINT_UNAVAILABLE" });
});
test("a Provider without parallel fork support still waits for the source turn", async t => {
  const { store, service, input, creates } = await fixture(t, { forkWhileBusy: false });
  store.db.run("UPDATE sessions SET status='running' WHERE id='source'");
  await assert.rejects(service.preview("source", "a1", desktop), { code: "FORK_SOURCE_BUSY" });
  await assert.rejects(service.create("source", input, desktop), { code: "FORK_SOURCE_BUSY" });
  assert.equal(creates(), 0);
});
test("fork preview identifies the exact source turn and rejects the retired priority field", async t => {
  const { service, input } = await fixture(t);
  const preview = await service.preview("source", "a1", desktop);
  assert.equal(preview.sourceSessionTitle, "source");
  assert.equal(preview.sourceTurnNumber, 1);
  assert.equal(preview.sourceExcerpt, "first");
  assert.equal("priority" in preview, false);
  await assert.rejects(service.create("source", { ...input, priority: "medium" }, desktop), { code: "INVALID_FORK_INPUT" });
});
test("Project Chat cannot fork", async t => {
  const { store, service, input, creates } = await fixture(t, { projectChat: true });
  assert.equal(store.getSession("source").sessionKind, "projectChat");
  await assert.rejects(service.create("source", input, desktop), { code: "FORK_KIND_UNSUPPORTED" });
  assert.equal(creates(), 0);
});

test("finalization retries retain the same target and do not duplicate history or audit events", async t => {
  const { store, service, input, creates } = await fixture(t);
  await service.create("source", input, desktop);
  store.db.run("UPDATE session_fork_operations SET state='finalizing' WHERE request_id=?", [input.requestId]);
  (await assert.rejects(async () => (await service.assertCanDispatch("target")), { code: "FORK_NOT_READY" }));
  let copies = 0;
  const copy = service.copyTimeline.bind(service);
  service.copyTimeline = async (...args) => { copies++; return copy(...args); };
  await Promise.all([service.create("source", input, desktop), service.create("source", input, desktop)]);
  assert.equal(copies, 1);
  assert.equal(creates(), 1);
  assert.equal(store.getItems("target").length, 2);
  assert.equal(store.selectOne("SELECT COUNT(*) AS n FROM session_events WHERE event_id=?", ["fork:target"]).n, 1);
  assert.equal(store.selectOne("SELECT COUNT(*) AS n FROM session_items WHERE session_id='target' AND logical_session_id='logical:target'").n, 2);
  (await service.assertCanDispatch("target"));
});

test("fork users are authenticated out of band, including in-flight and stored replays", async t => {
  const { service, input, creates } = await fixture(t);
  for (const actorId of [undefined, "agent:test", "logical:source", "user:paired-device:", "user:paired-device:bad id"]) {
    await assert.rejects(service.preview("source", input.itemId, { actorId }), { code: "FORK_USER_REQUIRED" });
    await assert.rejects(service.create("source", input, { actorId }), { code: "FORK_USER_REQUIRED" });
  }
  for (const field of ["actorId", "sourceSessionId", "parentWorkerSessionId", "workerSessionId", "projectId", "providerId", "sandbox"]) {
    await assert.rejects(service.create("source", { ...input, [field]: DESKTOP_TASK_CREATOR }, desktop), { code: "INVALID_FORK_INPUT" });
  }
  assert.equal(creates(), 0);
  const paired = { actorId: "user:paired-device:device:one" };
  const grant = { revalidate() {}, publish: action => action() };
  await assert.rejects(service.create("source", input, paired), { code: "FORK_USER_REQUIRED" });
  const first = service.create("source", input, paired, grant);
  await assert.rejects(service.create("source", input, paired), { code: "FORK_USER_REQUIRED" });
  await assert.rejects(service.create("source", input, desktop), { code: "FORK_IDEMPOTENCY_CONFLICT" });
  await first;
  await assert.rejects(service.create("source", input, paired), { code: "FORK_USER_REQUIRED" });
  await assert.rejects(service.create("source", input, { actorId: "user:paired-device:device:two" }, grant),
    { code: "FORK_IDEMPOTENCY_CONFLICT" });
  await assert.rejects(service.create("source", input, desktop), { code: "FORK_IDEMPOTENCY_CONFLICT" });
  assert.equal(creates(), 1);
});

test("a Provider with no fork capability cannot reserve a target", async t => {
  const { service, input, creates } = await fixture(t);
  service.registry.requireCapability = () => { throw Object.assign(new Error("unsupported"), { code: "CAPABILITY_UNSUPPORTED" }); };
  await assert.rejects(service.create("source", input, desktop), { code: "CAPABILITY_UNSUPPORTED" });
  assert.equal(await service.operation(input.requestId) ?? null, null);
  assert.equal(creates(), 0);
});

test("a retry cannot copy history into a different target binding", async t => {
  const { store, service, input, creates } = await fixture(t);
  const events = [];
  service.onChanged = type => events.push(type);
  service.copyMetadata = async () => { throw Object.assign(new Error("interrupted"), { code: "COPY_INTERRUPTED" }); };
  await assert.rejects(service.create("source", input, desktop), { code: "COPY_INTERRUPTED" });
  const operation = await service.operation(input.requestId);
  assert.equal(operation.state, "finalizing");
  assert.equal(operation.target_session_id, "target");
  assert.deepEqual(store.listSessionPage({ sessionId: "target" }).items, []);
  store.db.run("UPDATE provider_thread_bindings SET binding_id='binding:replacement' WHERE logical_session_id='logical:target'");
  service.copyMetadata = async () => assert.fail("metadata must not be copied to a different binding");
  await assert.rejects(service.create("source", input, desktop), { code: "FORK_TARGET_CHANGED" });
  assert.deepEqual(events, []);
  assert.equal(creates(), 1);
  assert.equal(store.getItems("target").length, 0);
});
