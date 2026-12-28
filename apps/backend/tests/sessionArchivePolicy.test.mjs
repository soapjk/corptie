import { prepareLegacySchemaFixture } from "./helpers/legacySchemaFixture.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {clientStateForTest} from "./helpers/clientProjectionFixture.mjs";
import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import {
  assertManualSessionArchiveAllowed,
  resolveSessionArchiveState
} from "../src/domain/sessionArchivePolicy.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ChildDeliveryApprovalService } from "../src/application/childDeliveryApprovalService.mjs";

test("the shared archive policy varies by Session kind", () => {
  assert.deepEqual(
    resolveSessionArchiveState({ sessionKind: "assistantChat", archived: true }),
    { archived: true, reason: "manual" }
  );
  assert.deepEqual(
    resolveSessionArchiveState(
      { sessionKind: "worker", archived: false },
      { workerSessionStatus: "done" }
    ),
    { archived: false, reason: null }
  );
  assert.deepEqual(
    resolveSessionArchiveState({ sessionKind: "projectChat", archived: false }),
    { archived: false, reason: null }
  );
});

test("only Assistant Sessions allow manual archive operations", () => {
  assert.doesNotThrow(() => assertManualSessionArchiveAllowed({
    id: "assistant:one",
    sessionKind: "assistantChat"
  }));
  for (const sessionKind of ["worker", "projectChat", "legacy"]) {
    assert.throws(
      () => assertManualSessionArchiveAllowed({ id: `${sessionKind}:one`, sessionKind }),
      (error) => error.code === "SESSION_MANUAL_ARCHIVE_UNSUPPORTED" && error.statusCode === 409
    );
  }
});

test("Worker archive membership follows explicit archive actions and publishes live State changes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-session-archive-policy-"));
  const store = new CorptieStore({
    dbPath: join(directory, "corptie.sqlite"),
    configPath: join(directory, "config.json")
  });
  try {
    await store.initialize();
    const agent = store.createAgent({ name: "Archive", role: "independentContributor" });
    store.createProject({ id: "work:one", name: "Project" });
    store.createWorkerSession({
      id: "session:worker",
      projectId: "work:one",
      title: "Work_item",
      lifecycleState: "in_progress"
    });
    store.upsertSession({
      id: "session:worker",
      title: "Worker",
      agent: "Agent",
      provider: "codex-app-server",
      status: "complete",
      sessionKind: "worker",
      projectId: "work:one",
      workerSessionId: "session:worker"
    });
    store.bindSessionToWorkerSession("session:worker","session:worker","work:one");
    store.upsertSession({
      id: "session:assistant",
      title: "Assistant",
      agent: "Assistant",
      provider: "codex-app-server",
      status: "complete",
      sessionKind: "assistantChat"
    });
    store.createLogicalSessionRoute({
      logicalSessionId: "session:worker",
      legacySessionId: "session:worker",
      providerThreadId: "thread:worker",
      providerSessionId: "thread:worker",
      providerId: "codex-app-server",
      boundCwd: directory,
      sessionName: "Worker"
    });
    store.createLogicalSessionRoute({
      logicalSessionId: "logical:assistant",
      legacySessionId: "session:assistant",
      providerThreadId: "thread:assistant",
      providerSessionId: "thread:assistant",
      providerId: "codex-app-server",
      boundCwd: directory,
      sessionName: "Assistant"
    });
    const snapshot = () => ({
      sessions: store.listSessions({ archived: false }),
      tasks: store.listWorkerSessions()
    });
    const sync = clientStateForTest(store);

    store.archiveSession("session:worker", true);
    assert.equal(Boolean(store.getWorkerSession("session:worker").archived),true);
    store.archiveSession("session:worker", false);
    assert.equal(Boolean(store.getWorkerSession("session:worker").archived),false);
    assert.equal(store.archiveSession("session:assistant", true).archiveReason, "manual");
    assert.deepEqual(store.listSessions({ archived: false }).map((session) => session.id), ["session:worker"]);
    assert.deepEqual(
      store.listSessions({ archived: true }).map((session) => session.id),
      ["session:assistant"]
    );

    let revision = (await sync.snapshot()).revision;
    const beforeArchive = store.getWorkerSession("session:worker");
    const expected = { historicalSessionId:"session:worker", logicalSessionId:"session:worker", routingVersion:1 };
    for (const replacement of [{logicalSessionId:"logical:assistant"},{routingVersion:2},{historicalSessionId:"session:assistant"}]) {
      assert.throws(() => store.setWorkerSessionArchived("session:worker", true, {...expected,...replacement}),{code:"SESSION_BINDING_CHANGED"});
    }
    assert.equal(store.getSession("session:worker").archived,false);
    store.setWorkerSessionArchived("session:worker", true, expected);
    assert.throws(() => store.setWorkerSessionArchived("session:worker", true, {...expected, routingVersion: -1}), {code:"SESSION_BINDING_CHANGED"});
    assert.equal(store.getWorkerSession("session:worker").lifecycle_state, beforeArchive.lifecycle_state);
    assert.equal(store.getSession("session:worker").archiveReason, "system");
    assert.deepEqual(store.listSessions({ archived: false }), []);
    assert.deepEqual((await sync.changesAfter(revision)).deletes.sessions, ["session:worker"]);
    assert.equal(store.listSessionPage({ archived: true, sessionKind: "worker", limit: 50 }).items.length, 1);
    revision = (await sync.snapshot()).revision;
    store.setWorkerSessionArchived("session:worker", false);
    assert.equal(store.getWorkerSession("session:worker").lifecycle_state, beforeArchive.lifecycle_state);
    assert.equal(store.getSession("session:worker").archived, false);
    assert.ok((await sync.changesAfter(revision)).upserts.sessions.some((session) => session.id === "session:worker"));
    store.updateWorkerSession("session:worker", { executionStatus: "running" });
    assert.throws(() => store.setWorkerSessionArchived("session:worker", true), { code: "TASK_ARCHIVE_BUSY" });
    store.updateWorkerSession("session:worker", { executionStatus: "idle" });
    const originalPendingWake = store.hasPendingScheduledWakeForWorkerSession;
    store.hasPendingScheduledWakeForWorkerSession = () => true;
    assert.throws(() => store.setWorkerSessionArchived("session:worker", true), { code: "TASK_ARCHIVE_PENDING_WAKE" });
    store.hasPendingScheduledWakeForWorkerSession = originalPendingWake;
    assert.equal(store.getWorkerSession("session:worker").archived, 0);
    revision = (await sync.snapshot()).revision;
    const completionService = new ChildDeliveryApprovalService({ store:projectWorkspaceTestStore(store) });
    await assert.rejects(completionService.issueMacOSIntent("session:worker", {
      requestId: "archive-completion-intent", interactionId: "archive-completion-click",
      uiSurface: "task_completion_confirmation", displayedWorkerSessionId: "session:worker"
    }, { type: "user", id: "user:local-macos" }), { code: "CHILD_DELIVERY_REQUIRED" });
    assert.equal(store.getSession("session:worker").archived, false);
    assert.ok(!(await sync.changesAfter(revision)).deletes.sessions.includes("session:worker"));
    store.enqueueAgentTask({ operationId: "follow-up", agentId: agent.agentId, sessionId: "session:worker",
      kind: "user", priority: 0, text: "中英文", source: {type:"desktop"} });
    assert.throws(() => store.setWorkerSessionArchived("session:worker", true), { code:"TASK_ARCHIVE_BUSY" });
    assert.equal(store.getAgentTask("follow-up").status, "queued");
    assert.equal(store.getSession("session:worker").archived, false);
    store.updateAgentTask("follow-up", { status: "cancelled" });
    store.setWorkerSessionArchived("session:worker", true, expected);
    assert.equal(store.getLogicalSession("session:worker").archived, true);
    const firstArchivePage = store.listSessionPage({ archived: true, limit: 1 });
    assert.equal(firstArchivePage.items.length, 1);
    assert.equal(firstArchivePage.hasMore, true);
    assert.ok(firstArchivePage.nextCursor);
    const secondArchivePage = store.listSessionPage({
      archived: true,
      limit: 1,
      cursor: firstArchivePage.nextCursor
    });
    assert.equal(secondArchivePage.items.length, 1);
    assert.notEqual(secondArchivePage.items[0].id, firstArchivePage.items[0].id);
    assert.equal(secondArchivePage.hasMore, false);
    const workerArchivePage = store.listSessionPage({
      archived: true,
      sessionKind: "worker",
      limit: 50
    });
    assert.deepEqual(workerArchivePage.items.map((session) => session.id), ["session:worker"]);
    assert.equal(workerArchivePage.hasMore, false);
    const directArchiveLookup = store.listSessionPage({
      archived: true,
      sessionId: "session:assistant",
      limit: 1
    });
    assert.deepEqual(directArchiveLookup.items.map((session) => session.id), ["session:assistant"]);
    assert.equal(directArchiveLookup.hasMore, false);
    assert.deepEqual(
      [...store.listSessionTimelineRevisions(["session:worker"]).keys()],
      ["session:worker"],
      "resident metadata queries must stay bounded to the requested Session window"
    );
    assert.deepEqual([...store.listSessionMessageCursors(["session:worker"]).keys()], ["session:worker"]);
    assert.deepEqual([...store.listLatestSessionMessageTimes(["session:worker"]).keys()], []);

    revision = (await sync.snapshot()).revision;
    store.setWorkerSessionArchived("session:worker", false);
    const reopenedChanges = (await sync.changesAfter(revision));
    assert.deepEqual(reopenedChanges.upserts.sessions.map((session) => session.id), ["session:worker"]);
    assert.equal(reopenedChanges.upserts.sessions[0].archived, false);
    assert.deepEqual(
      store.listSessions({ archived: true }).map((session) => session.id),
      ["session:assistant"]
    );
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("v45 retains a historical archive, the original checklist and unattempted follow-up until manual restore", async t => {
  const store = new CorptieStore({dbPath:":memory:", configPath:"/unused-archive-migration", manageProcessEnvironment:false});
  t.after(() => store.close());
  await store.initialize({resolveDataPath:false,initializeRuntimeIndexes:false});
  const agent = store.createAgent({name:"Legacy"});
  const project = store.createProject({name:"Legacy"});
  const task = store.createWorkerSession({id:"session:old",title:"Legacy",projectId:project.id,mainAgentId:agent.agentId});
  const sessionId = "session:old", logicalSessionId = task.id, now = new Date().toISOString();
  store.createSession({id:sessionId,status:"complete",title:"Legacy",agentId:agent.agentId,provider:"test",
    sessionKind:"worker",projectId:project.id,workerSessionId:task.id});
  store.createLogicalSessionRoute({logicalSessionId,legacySessionId:sessionId,providerThreadId:"old-thread",
    providerSessionId:"old-native",providerId:"test",boundCwd:"/tmp",sessionName:"Legacy"});
  store.enqueueAgentTask({operationId:"next",sessionId,agentId:agent.agentId,kind:"user",priority:100,
    text:"中英文",source:{type:"desktop"}});
  prepareLegacySchemaFixture(store.db);
  store.db.run("PRAGMA user_version=45");
  const plan = {planId:"plan",logicalSessionId,taskId:task.id,anchorTurnId:"initial",steps:[{status:"completed"}]};
  store.db.run("INSERT INTO execution_checklists VALUES(?,?,?,?)",[task.id,logicalSessionId,JSON.stringify(plan),now]);
  store.db.run("INSERT INTO task_completion_authorizations VALUES(?,?,?,?,?,?)",
    ["old",task.id,project.id,"session_tool","nonce",now]);
  store.db.run("UPDATE tasks SET lifecycle_state='done',completion_operation_id='old' WHERE id=?",[task.id]);
  assert.equal(store.migrate(),true);
  assert.equal(store.migrate(),false);
  assert.equal(store.getSession(sessionId).archived,true);
  assert.equal(store.getLogicalSession(logicalSessionId).archived,true);
  assert.equal(store.getAgentTask("next").status,"queued");
  const {taskId, ...rest} = plan;
  assert.deepEqual(store.records.executionChecklist.currentPlan(task.id),{...rest,workerSessionId:taskId});
  store.setWorkerSessionArchived(task.id,false);
  assert.equal(store.getSession(sessionId).archived,false);
  assert.equal(store.getLogicalSession(logicalSessionId).activeBinding.providerSessionId,"old-native");
  assert.equal(store.getAgentTask("next").status,"queued");
  assert.deepEqual(store.selectAll("PRAGMA foreign_key_check"),[]);
});
