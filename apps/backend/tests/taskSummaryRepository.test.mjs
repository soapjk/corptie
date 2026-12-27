import assert from "node:assert/strict";
import test from "node:test";
import { TaskSummaryRepository, retainUnresolvedAttention } from "../src/store/taskSummaryRepository.mjs";
import { presentTaskSummary, taskSummaryDefinitionHash, TASK_SUMMARY_PROMPT_VERSION } from "../src/application/taskSummaryContract.mjs";

test("failure and blocker persist the same string code in the job and public summary", () => {
  const workerSessionId = "session:one";
  const content = { focus: "keep the last summary" };
  const row = { user_summary_json: JSON.stringify({ state: "ready", content }) };
  let job, saves = 0;
  const repository = new TaskSummaryRepository({
    runInTransaction: body => body(),
    getWorkerSession: () => row,
    selectOne: () => job,
    scheduleSave: () => saves++,
    db: {
      getRowsModified: () => 1,
      run(sql, args) {
        if (sql.includes("UPDATE logical_sessions")) row.user_summary_json = args[0];
        else if (sql.includes("INSERT INTO session_summary_jobs")) job = { status: "blocked", error_code: args[1] };
        else job = { status: "failed", error_code: args[0] };
      }
    }
  });
  assert.equal(repository.fail({ workerSessionId, generation: 1, operationID: "op" }, -32603), true);
  assert.equal(job.error_code, "-32603");
  assert.deepEqual(presentTaskSummary(row), { state: "failed", content, errorCode: "-32603" });
  repository.block(workerSessionId, 0);
  repository.block(workerSessionId, 0);
  assert.equal(job.error_code, "0");
  assert.deepEqual(presentTaskSummary(row), { state: "blocked", content, errorCode: "0" });
  assert.equal(saves, 2);
  repository.block(workerSessionId, { message: "private" });
  assert.equal(presentTaskSummary(row).errorCode, "TASK_SUMMARY_BLOCKED");
});

test("unknown preserves unresolved attention, explicit resolution and new scope clear it", () => {
  const basis = { sessionID: "session:one", taskRevision: 1 };
  const previous = { basis, intervention: "required", reason: "等待测试", nextAction: "查看效果" };
  const retained = retainUnresolvedAttention(previous, { intervention: "insufficient_evidence" }, basis);
  assert.equal(retained.intervention, "required");
  assert.equal(retained.nextAction, "查看效果");
  assert.deepEqual(retainUnresolvedAttention({ basis, intervention: "insufficient_evidence", retainedAttention: retained }, { intervention: "insufficient_evidence" }, basis), retained);
  assert.equal(retainUnresolvedAttention(previous, { intervention: "not_required" }, basis), null);
  assert.equal(retainUnresolvedAttention(previous, { intervention: "insufficient_evidence" }, { ...basis, taskRevision: 2 }), null);
  assert.equal(retainUnresolvedAttention(previous, { intervention: "insufficient_evidence" }, { ...basis, sessionID: "session:other" }), null);
});

test("cancelling absent summary project leaves a newly created Task untouched", () => {
  const writes = [];
  const task = { id: "session:worker-new", ownership_revision: 1, user_summary_json: null };
  const repository = new TaskSummaryRepository({
    getWorkerSession: () => task,
    runInTransaction: (body) => body(),
    db: { run: (sql) => writes.push(sql) },
    scheduleSave: () => assert.fail("No Task change should be saved")
  });
  repository.cancel(task.id);
  assert.equal(task.ownership_revision, 1);
  assert.equal(task.user_summary_json, null);
  assert.equal(writes.some((sql) => /UPDATE logical_sessions\b/.test(sql)), false);
});

test("repeated capability blockers do not rewrite Task versions or job generations", () => {
  const repository = new TaskSummaryRepository({
    runInTransaction: (body) => body(),
    getWorkerSession: id => ({id}),
    selectOne: () => ({ status: "blocked", error_code: "BACKGROUND_AGENT_UNAVAILABLE" }),
    db: { run: () => assert.fail("same blocker must be a no-op") }
  });
  repository.block("session:worker-1", "BACKGROUND_AGENT_UNAVAILABLE");
});

test("cancelling an existing summary still invalidates its content", () => {
  const writes = [];
  const content = { focus: "Previous focus" };
  const repository = new TaskSummaryRepository({
    getWorkerSession: () => ({ user_summary_json: JSON.stringify({ state: "ready", content }) }),
    runInTransaction: (body) => body(),
    db: { run: (sql, parameters) => writes.push({ sql, parameters }) },
    scheduleSave: () => {}
  });
  repository.cancel("session:worker-existing");
  const update = writes.find(({ sql }) => /UPDATE logical_sessions\b/.test(sql));
  assert.deepEqual(JSON.parse(update.parameters[0]), { state: "stale", content });
});

test("read projection downgrades stale summaries without modifying persisted content", () => {
  const task = { id: "session:worker", title: "Task", description: "Definition", revision: 2,
    legacy_session_id: "session:1", lifecycle_state: "in_progress", execution_status: "idle" };
  const summary = { state: "ready", content: { schemaVersion: 1, focus: "Focus", basis: {
    workerSessionId: task.id, taskRevision: 2, sessionID: "session:1", lifecycleState: "in_progress",
    definitionHash: taskSummaryDefinitionHash(task), promptVersion: TASK_SUMMARY_PROMPT_VERSION
  } } };
  task.user_summary_json = JSON.stringify(summary);
  assert.deepEqual(presentTaskSummary(task), summary);
  for (const patch of [{ revision: 3 }, { title: "Changed without revision" }, {id:"session:foreign"},
    { legacy_session_id: "session:2" }, { archived: true }, { execution_status: "running" },
    { deletion_status: "deleting" }, { lifecycle_state: "done" }]) {
    const projected = presentTaskSummary({ ...task, ...patch });
    assert.equal(projected.state, "stale");
    assert.deepEqual(projected.content, summary.content);
  }
  assert.equal(JSON.parse(task.user_summary_json).state, "ready");
});

function fixture() {
  const writes = [];
  const published = [];
  const repository = new TaskSummaryRepository({
    runInTransaction: (body) => body(),
    getWorkerSession: () => ({ title: "现有标题", auto_title_enabled: 1, user_summary_json: null }),
    db: { run: (sql, parameters) => writes.push({ sql, parameters }) }
  });
  const claim = { workerSessionId: "session:worker-1", generation: 2, operationID: "summary:2", basis: { hash: "basis:2", sessionID: "session:1" } };
  repository.get = () => ({ generation: 2, operation_id: "summary:2", status: "running" });
  repository.basis = () => claim.basis;
  repository.publish = (...values) => published.push(values);
  return { repository, claim, writes, published };
}

test("successful summary stores exactly the content published to the card", () => {
  const { repository, claim, writes, published } = fixture();
  assert.equal(repository.complete(claim, { focus: "Focus", sourceRefs: ["message:1"] }, {
    providerId: "provider:1", inputHash: "input:hash"
  }), true);
  assert.match(writes[0].sql, /INSERT INTO session_summary_versions/);
  assert.deepEqual(writes[0].parameters.slice(0, 5), ["session:worker-1", 2, "summary:2", "basis:2", "input:hash"]);
  assert.match(writes[0].parameters[5], /^[a-f0-9]{64}$/);
  assert.deepEqual(JSON.parse(writes[0].parameters[6]), published[0][2]);
  assert.equal(published[0][1], "ready");
});

test("automatic title and summary publish together with post-rename basis and audit", () => {
  const { repository, claim, writes, published } = fixture();
  const task = { title: "旧标题" };
  repository.store.getWorkerSession = () => task;
  repository.basis = () => ({ ...claim.basis, hash: task.title === "旧标题" ? "basis:2" : "renamed" });
  repository.store.renameSession = (id, title) => {
    assert.equal(id, claim.basis.sessionID);
    task.title = title;
  };
  assert.equal(repository.complete(claim, { suggestedTitle: "新标题" }), true);
  assert.equal(task.title, "新标题");
  assert.deepEqual(published[0][2].titleChange, { from: "旧标题", to: "新标题" });
  assert.equal(published[0][2].basis.hash, "renamed");
  assert.ok(!writes[0].sql.includes("updated_at"));
});

test("unchanged suggested title produces no title write", () => {
  const { repository, claim, writes } = fixture();
  repository.store.getWorkerSession = () => ({ title: "相同标题" });
  repository.complete(claim, { suggestedTitle: "相同标题" });
  assert.ok(writes.every(({ sql }) => !sql.startsWith("UPDATE logical_sessions SET title=")));
});

test("disabling automatic titles during generation keeps the current title but still publishes the summary", () => {
  const { repository, claim, writes, published } = fixture();
  repository.store.getWorkerSession = () => ({ title: "手动标题", auto_title_enabled: 0 });
  assert.equal(repository.complete(claim, { suggestedTitle: "模型标题", focus: "继续工作" }), true);
  assert.ok(writes.every(({ sql }) => !sql.startsWith("UPDATE logical_sessions SET title=")));
  assert.equal(published[0][1], "ready");
  assert.equal(published[0][2].focus, "继续工作");
  assert.equal(published[0][2].titleChange, undefined);
});

test("manual edit during generation prevents automatic rename", () => {
  const { repository, claim, writes } = fixture();
  repository.basis = () => ({ hash: "user-edited-title" });
  repository.request = () => {};
  assert.equal(repository.complete(claim, { suggestedTitle: "过期建议" }), false);
  assert.deepEqual(writes, []);
});

test("superseded operation cannot create history or replace the card", () => {
  const { repository, claim, writes, published } = fixture();
  repository.get = () => ({ generation: 3, operation_id: "summary:3", status: "running" });
  assert.equal(repository.complete(claim, {}), false);
  assert.deepEqual(writes, []);
  assert.deepEqual(published, []);
});

test("changed basis schedules a fresh generation without recording stale success", () => {
  const { repository, claim, writes, published } = fixture();
  repository.basis = () => ({ hash: "new-basis" });
  const requested = [];
  repository.request = (id) => requested.push(id);
  assert.equal(repository.complete(claim, {}), false);
  assert.deepEqual(requested, ["session:worker-1"]);
  assert.deepEqual(writes, []);
  assert.deepEqual(published, []);
});

test("summary basis requires the exact public projection of the worker", () => {
  const worker = {id:"session:worker",project_id:"p",legacy_session_id:"session:public",title:"Worker"};
  const session = {id:worker.legacy_session_id,workerSessionId:worker.id,logicalSessionId:worker.id,projectId:"p"};
  const store = {getWorkerSession:()=>worker,getSession:()=>session,selectOne:()=>({revision:3,title_revision:1})};
  const repository = new TaskSummaryRepository(store);
  assert.equal(repository.basis(worker.id).sessionID,session.id);
  for (const changed of [{workerSessionId:"session:other"},{logicalSessionId:"session:shadow"},{projectId:"other"},{deletedAt:"now"}]) {
    store.getSession=()=>({...session,...changed});
    assert.equal(repository.basis(worker.id),null);
  }
  worker.legacy_session_id=null;
  store.getSession=assert.fail;
  assert.equal(repository.basis(worker.id),null);
});
