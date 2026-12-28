import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import {AsyncCorptieStore} from "../src/store/asyncCorptieStore.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { TaskDeletionService } from "../src/application/taskDeletionService.mjs";
import { ChildTaskDiscardConfirmationService } from "../src/application/childTaskDiscardConfirmationService.mjs";
import { ClientSessionAPI } from "./helpers/clientSessionTestAPI.mjs";

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "corptie-discard-approval-"));
  const store = new CorptieStore({ dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json"), manageProcessEnvironment: false });
  await store.initialize({ resolveDataPath: false });
  t.after(async () => { await store.close(); await rm(directory, { recursive: true, force: true }); });
  const agent = store.createAgent({ name: "Test", provider: "codex-app-server" });
  const project = store.createProject({ name: "Test" });
  const parent = store.createWorkerSession({ id: "session:parent", title: "Parent", projectId: project.id, mainAgentId: agent.agentId });
  const child = store.createWorkerSession({ title: "Child", projectId: project.id, mainAgentId: agent.agentId, parentWorkerSessionId: parent.id }, {},
    { expectedParentResourceVersion: store.getWorkerSession(parent.id).ownership_revision });
  store.upsertSession({ id: "session:parent", title: "Parent", provider: "codex-app-server", agentId: agent.agentId,
    projectId: project.id, logicalSessionId: parent.id, workerSessionId: parent.id, sessionKind: "worker", status: "idle" });
  store.bindSessionToWorkerSession("session:parent", parent.id, project.id);
  store.createLogicalSessionRoute({logicalSessionId:"session:parent",legacySessionId:"session:parent",
    providerThreadId:"thread:parent",providerSessionId:"session:parent",providerId:"codex-app-server",boundCwd:directory,sessionName:"Parent"});
  const calls = [], events = [];
  let inspection = { status: "available", repositoryId: "fixture", worktree: { worktreeId: "worktree:child", path: "/fixture/child", branchName: "task/child",
    dirty: false, statusSummary: "", mergedIntoMain: false, deliveryComparison: { delivered: false, commitCount: 1 } } };
  store.db.run(`INSERT INTO session_delivery_worktrees(worker_session_id,repository_id,worktree_id,startup_operation_id,created_at,updated_at)
    VALUES (?, 'fixture', 'worktree:child', 'fixture', 'now', 'now')`, [child.id]);
  const port = projectWorkspaceTestStore(store);
  const deletion = new TaskDeletionService({ store: port,
    authorize: ({ actor, task }) => task.project_id === project.id && (actor.type === "parent_session" && actor.id === "session:parent"
      || actor.type === "user" && ["user:local-macos", "user:paired-device:device"].includes(actor.id)),
    inspectWorktree: async () => typeof inspection === "function" ? inspection() : inspection,
    removeWorktree: async () => { calls.push("remove"); return {}; },
    deleteSession: async id => { calls.push("session"); store.deleteSession(id); },
    handleArtifacts: async () => { calls.push("artifacts"); return {}; } });
  const service = new ChildTaskDiscardConfirmationService({ store: port, deletion, emitEvent: (...args) => events.push(args) });
  const actor = { type: "parent_session", id: "session:parent" };
  const request = (patch = {}) => deletion.request(child.id, { idempotencyKey: "discard-one", stopRunning: true, ...patch }, actor);
  const reference = { sessionId: "session:parent", logicalSessionId: "session:parent" };
  const respond = (id, optionId = "approve", source = { type: "desktop" }) => service.respond(reference,
    { itemId: id, optionId, approved: optionId === "approve" }, source);
  return { store, deletion, service, actor, child, calls, events, request, reference, respond,
    setInspection: next => { inspection = next; } };
}

test("direct deletion only stages one durable approval and notification without freezing or side effects", async t => {
  const f = await fixture(t), receipt = await f.request();
  assert.equal(receipt.accepted, false); assert.equal(receipt.requiresUserConfirmation, true);
  assert.equal(f.store.getWorkerSession(f.child.id).deletion_status, null);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_deletion_operations").n, 0);
  assert.deepEqual(f.calls, []);
  assert.equal((await f.request()).confirmationId, receipt.confirmationId);
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0][0], "ChildTaskDiscardConfirmationRequested");
  assert.match(f.events[0][1].notice.body, /不会先合入/);
  assert.equal((await f.service.pendingNotices()).length, 1);
  await assert.rejects(f.request({ artifactDisposition: "delete" }), { code: "TASK_DELETE_IDEMPOTENCY_CONFLICT" });
});

test("an outstanding discard decision cannot authorize a child moved to another parent", async t => {
  const f = await fixture(t), receipt = await f.request();
  const other = f.store.createWorkerSession({projectId:f.child.project_id,title:"Replacement",mainAgentId:f.child.role_id});
  f.store.db.run("UPDATE logical_sessions SET parent_logical_session_id=? WHERE logical_session_id=?", [other.id, f.child.id]);
  await assert.rejects(f.respond(receipt.confirmationId), {code:"APPROVAL_NOT_PENDING"});
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_deletion_operations").n, 0);
  assert.deepEqual(f.calls, []);
});

test("a different worktree cannot receive the pending discard permission", async t => {
  const f = await fixture(t), receipt = await f.request();
  f.store.db.run("UPDATE session_delivery_worktrees SET worktree_id=? WHERE worker_session_id=?", ["worktree:other", f.child.id]);
  await assert.rejects(f.respond(receipt.confirmationId), { code: "APPROVAL_NOT_PENDING" });
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_deletion_operations").n, 0);
  assert.deepEqual(f.calls, []);
});

test("reject keeps the child; an Agent cannot approve by supplying a boolean", async t => {
  const f = await fixture(t), receipt = await f.request();
  await assert.rejects(f.respond(receipt.confirmationId, "approve", { type: "agent" }), { code: "TASK_DELETE_USER_CONFIRMATION_REQUIRED" });
  await f.respond(receipt.confirmationId, "reject");
  assert.equal((await f.service.pendingNotices()).length, 0);
  assert.equal((await f.request()).status, "submitted");
  assert.equal(f.store.getWorkerSession(f.child.id).deletion_status, null);
  assert.deepEqual(f.calls, []);
  await assert.rejects(f.respond(receipt.confirmationId), { code: "APPROVAL_NOT_PENDING" });
});

test("explicit user click admits one existing deletion operation and replay does not delete again", async t => {
  const f = await fixture(t), receipt = await f.request();
  await Promise.all([f.respond(receipt.confirmationId), f.respond(receipt.confirmationId)]);
  const rows = f.store.selectAll("SELECT operation_id,input_json FROM session_deletion_operations");
  assert.equal(rows.length, 1);
  assert.equal(JSON.parse(rows[0].input_json).actor.id, "user:local-macos");
  assert.equal(JSON.parse(rows[0].input_json).acknowledgeDataLoss, true);
  await f.deletion.inFlight.get(rows[0].operation_id);
  assert.equal((await f.deletion.getOperation(rows[0].operation_id)).state, "succeeded");
  await f.respond(receipt.confirmationId);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_deletion_operations").n, 1);
});

for (const [identity, expectedActor] of [
  [{ deviceId: "device" }, "user:paired-device:device"],
  [{ deviceId: "desktop-session-sync", desktopOwner: true }, "user:local-macos"]
]) test("pending confirmation survives service reconstruction and uses " + expectedActor, async t => {
  const f = await fixture(t), receipt = await f.request();
  const restored = new ChildTaskDiscardConfirmationService({ store: projectWorkspaceTestStore(f.store), deletion: f.deletion });
  assert.equal((await restored.pendingNotices())[0].id, receipt.confirmationId);
  const api = new ClientSessionAPI({ store: f.store, resolveSession: () => f.reference.sessionId,
    respondToApproval: (_session, input, source) => restored.respond(f.reference, input, source) });
  await api.approval(identity, "session:parent", { itemId: receipt.confirmationId, optionId: "approve" });
  const rows = f.store.selectAll("SELECT operation_id,input_json FROM session_deletion_operations");
  assert.equal(rows.length, 1);
  assert.equal(JSON.parse(rows[0].input_json).actor.id, expectedActor);
  assert.equal(JSON.parse(rows[0].input_json).acknowledgeDataLoss, true);
  await f.deletion.inFlight.get(rows[0].operation_id);
  assert.equal((await f.deletion.getOperation(rows[0].operation_id)).state, "succeeded");
});


test("restart cannot apply a deletion without its exact target", async t => {
  const f = await fixture(t);
  const old = f.store.beginWorkerSessionDeletionOperation(f.child.id, { mode: "force", artifactDisposition: "retain", actor: f.actor }, "no-target");
  await assert.rejects(projectWorkspaceTestStore(f.store).claimWorkerSessionDeletionPass(old.operationId, null),
    { code: "TASK_DELETE_SCOPE_INVALID" });
  assert.deepEqual(f.calls, []);
});

test("restart of a parent-owned deletion with a bound target stages confirmation instead of continuing cleanup", async t => {
  const f = await fixture(t);
  const old = f.store.beginWorkerSessionDeletionOperation(f.child.id, { mode: "force", artifactDisposition: "retain", actor: f.actor,
    target: { version: 1, workerSessionId: f.child.id, projectId: f.child.project_id, parentWorkerSessionId: "session:parent",
      worktreeId: "worktree:child", repositoryId: "fixture", path: "/fixture/child", sessionIds: [], artifactIds: [] }
  }, "before-confirmation");
  await f.deletion.recoverInterruptedDeletions();
  await f.deletion.inFlight.get(old.operationId);
  await t.waitFor(async () => assert.ok((await f.service.pendingNotices()).length));
  const current = await f.deletion.getOperation(old.operationId);
  assert.equal(current.state, "failed");
  assert.equal(current.errorCode, "TASK_DELETE_USER_CONFIRMATION_REQUIRED");
  assert.equal((await f.service.pendingNotices()).length, 1);
  assert.deepEqual(f.calls, []);
});


test("confirmation composition is safe before asynchronous Store initialization", async () => {
  const deletion = {};
  const service = new ChildTaskDiscardConfirmationService({ store: new AsyncCorptieStore(), deletion });
  assert.deepEqual(await service.pendingNotices(), []);
  assert.equal(typeof deletion.requestUserConfirmation, "function");
});


const delivered = patch => ({ status: "available", repositoryId: "fixture", worktree: { worktreeId: "worktree:child", path: "/fixture/child", branchName: "task/child",
  dirty: false, statusSummary: "", mergedIntoMain: false, aheadOfMain: 4, deliveryComparison: { delivered: true, commitCount: 0 }, ...patch } });

test("clean work already delivered to parent is deleted directly even before promotion to main", async t => {
  const f = await fixture(t); f.setInspection(delivered());
  const result = await f.request();
  assert.equal(result.accepted, true);
  await f.deletion.inFlight.get(result.operation.operationId);
  assert.equal((await f.deletion.getOperation(result.operation.operationId)).state, "succeeded");
  assert.equal(f.calls.filter(x => x === "remove").length, 1);
  assert.equal((await f.service.pendingNotices()).length, 0);
  assert.equal(f.events.length, 0);
});

test("a child without code resources needs no discard confirmation", async t => {
  const f = await fixture(t); f.setInspection({ status: "none", worktree: null });
  const result = await f.request();
  await f.deletion.inFlight.get(result.operation.operationId);
  assert.equal((await f.deletion.getOperation(result.operation.operationId)).state, "succeeded");
  assert.equal(f.events.length, 0);
});

for (const patch of [
  { dirty: true, statusSummary: " M source.ts" },
  { dirty: true, statusSummary: "?? new.ts" },
  { dirty: true, statusSummary: "M  staged.ts" },
  { dirty: true, statusSummary: "" },
  { mergedIntoMain: true, deliveryComparison: { delivered: false, commitCount: 1 } }
]) test(`remaining child changes require confirmation: ${JSON.stringify(patch)}`, async t => {
  const f = await fixture(t); f.setInspection(delivered(patch));
  const result = await f.request();
  assert.equal(result.requiresUserConfirmation, true);
  assert.deepEqual(f.calls, []);
});

test("a pending confirmation expires when the child work has since been delivered", async t => {
  const f = await fixture(t), pending = await f.request();
  f.setInspection(delivered());
  const result = await f.request();
  await f.deletion.inFlight.get(result.operation.operationId);
  assert.equal((await f.deletion.getOperation(result.operation.operationId)).state, "succeeded");
  assert.equal(f.store.getSessionItem("session:parent", pending.confirmationId).status, "expired");
  assert.equal((await f.service.pendingNotices()).length, 0);
});

test("clean parent cleanup asks once if a cascaded descendant still has unmerged work", async t => {
  const f = await fixture(t);
  // A hierarchy persisted before the one-level creation limit.
  const nested = f.store.createWorkerSession({ title: "Nested", projectId: f.child.project_id, mainAgentId: f.child.role_id });
  f.store.db.run("UPDATE logical_sessions SET parent_logical_session_id=? WHERE logical_session_id=?", [f.child.id, nested.id]);
  const inspect = f.deletion.inspectWorktree;
  f.setInspection(delivered());
  f.deletion.inspectWorktree = async id => id === nested.id ? delivered({ dirty: true, statusSummary: "?? pending.ts" }) : inspect(id);
  const result = await f.request();
  assert.equal(result.requiresUserConfirmation, true);
  assert.equal((await f.service.pendingNotices()).length, 1);
  assert.deepEqual(f.calls, []);
});

test("new edits arriving after admission stop deletion and generate user confirmation", async t => {
  const f = await fixture(t);
  f.setInspection(delivered());
  f.deletion.removeWorktree = async () => {
    f.setInspection(delivered({dirty:true,statusSummary:"?? late.ts"}));
    throw Object.assign(new Error("late edit"),{code:"UNCOMMITTED_CHANGES"});
  };
  const result = await f.request();
  await f.deletion.inFlight.get(result.operation.operationId);
  await t.waitFor(async () => assert.ok((await f.service.pendingNotices()).length));
  assert.equal((await f.deletion.getOperation(result.operation.operationId)).errorCode, "TASK_DELETE_USER_CONFIRMATION_REQUIRED");
  assert.equal((await f.service.pendingNotices()).length, 1);
  assert.deepEqual(f.calls, []);
});
