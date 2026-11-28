import { sessionToolTestContext } from "./helpers/sessionToolTestAuthority.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { AsyncExecutionChecklistService as ExecutionChecklistService } from "../src/application/asyncCoordinationServices.mjs";
import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";
import { CoordinationEffectDispatcher } from "../src/application/coordinationEffectDispatcher.mjs";
import { VerificationBudgetService } from "../src/application/verificationBudgetService.mjs";
import { CoordinationReadService } from "../src/application/coordinationReadService.mjs";
import { verificationBudgetDynamicTools, callVerificationBudgetTool } from "../src/application/verificationBudgetDynamicTools.mjs";
import { handleVerificationBudgetHttp } from "../src/application/verificationBudgetHttpApi.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Ajv from "ajv";
import { createServer } from "node:http";
import { ClientDeviceAuthority } from "../src/application/clientDeviceAuthority.mjs";
import { ClientDeviceGateway } from "../src/application/clientDeviceGateway.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

async function fixture(t, { provider = "codex-app-server", dbPath = ":memory:", run } = {}) {
  const directory = dbPath === ":memory:" ? await mkdtemp(join(tmpdir(), "corptie-verification-worker-")) : null;
  dbPath = directory ? join(directory, "db.sqlite") : dbPath;
  const store = new CorptieStore({ dbPath, configPath: join(dirname(dbPath), "config.json"), dataRoot: dirname(dbPath), manageProcessEnvironment: false });
  await store.initialize({ resolveDataPath: false, initializeRuntimeIndexes: false });
  t.after(async () => { await store.close(); if (directory) await rm(directory, { recursive: true, force: true }); });
  const namedStore = projectWorkspaceTestStore(store);
  const agent = store.createAgent({ name: "BudgetWorker" });
  const project = await new ProjectApplicationService({ store: namedStore }).createProject({ name: "Budget", contributorAgentIds: [agent.agentId] });
  const task = store.createTask({ projectId: project.id, title: "Budget_task", mainAgentId: agent.agentId });
  const sessionId = "provider:budget";
  store.createSession({ id: sessionId, agentId: agent.agentId, title: "Budget", provider, projectId: project.id,
    taskId: task.id, raw: { activeTurnId: "turn:1" }, sessionKind: "worker" });
  store.createLogicalSessionRoute({ logicalSessionId: "logical:budget", legacySessionId: sessionId, providerThreadId: "budget", providerSessionId: sessionId,
    providerId: provider, boundCwd: "/tmp", sessionName: "Budget" });
  const logical = store.getLogicalSessionByLegacySessionId(sessionId);
  store.enqueueAgentTask({ taskId: "instruction:1", agentId: agent.agentId, sessionId, kind: "user", priority: 0,
    text: "Implement", source: { type: "desktop", messageId: "instruction:1" } });
  store.claimAgentTask("instruction:1");
  store.db.run("UPDATE agent_operations SET target_turn_id='turn:1' WHERE task_id='instruction:1'");
  const metadata = sessionToolTestContext(store, { sessionId, providerBindingId: logical.activeBinding.bindingId });
  const calls = [], interrupts = [];
  const service = new VerificationBudgetService({ store: namedStore,
    workingDirectory: () => "/tmp", run: run ?? (async (...args) => { calls.push(args); return { stdout: "passed", stderr: "" }; }),
    interrupt: async id => { interrupts.push(id); } });
  const input = id => ({ executionId: id, developmentComplete: true, commands: [{ file: "/usr/bin/true", args: [] }] });
  const drainEffects = async () => {
    const dispatcher = new CoordinationEffectDispatcher({ store: namedStore,
      handlers: { "verification.interrupt": input => service.executeInterruptEffect(input) } });
    try { await dispatcher.drain(); } finally { await dispatcher.close(); }
  };
  return { service, store, namedStore, drainEffects, task, metadata, calls, interrupts, input, logical, agent, project, sessionId };
}

test("one batch charges once and retries never rerun or duplicate outputs", async t => {
  const f = await fixture(t);
  const first = await f.service.execute(f.metadata, f.input("run:1"));
  assert.equal(first.results[0].stdout, "passed"); assert.equal(first.budget.used, 1);
  const retry = await f.service.execute(f.metadata, { ...f.input("run:1"), commands: [{ file: "changed", args: [] }] });
  assert.equal(retry.launch, false); assert.equal(f.calls.length, 1);
  assert.equal(f.store.selectOne("SELECT * FROM verification_budget_charges").stdout, undefined);
});

test("an unlimited instruction with prior usage is eligible for another batch", async t => {
  const f = await fixture(t);
  const get = async () => (await callVerificationBudgetTool(f.service, { context: f.metadata, arguments: { action: "get" } }));
  assert.equal((await get()).budget, null);
  assert.deepEqual((await get()).admission, { canStart: true, reason: "unlimited", code: null });
  await f.service.execute(f.metadata, f.input("run:1"));
  const state = (await get()).currentState;
  assert.equal(state.used, 1);
  assert.equal(state.remaining, null);
  assert.equal(state.status, "disabled");
  assert.equal(state.admission.canStart, true);
  assert.deepEqual((await f.service.stateForOperation("instruction:1")), state);
  const coordination = new CoordinationReadService({ store: f.namedStore });
  assert.deepEqual((await coordination.execute({ sessionId: f.sessionId, logicalSessionId: f.logical.logicalSessionId, bindingId: f.logical.activeBinding.bindingId }, f.task.id, { tool: "read_execution", taskId: f.task.id })).verification, state);
  const result = await f.service.execute(f.metadata, f.input("run:2"));
  assert.equal(result.admission.reason, "unlimited");
  assert.equal(result.budget.used, 2);
  assert.equal(f.calls.length, 2);
});

test("final permitted success completes; next round cannot launch and notifies once", async t => {
  const f = await fixture(t); (await f.service.setDefault(1));
  const result = await f.service.execute(f.metadata, f.input("run:1"));
  assert.equal((await f.service.inspect(f.metadata)).admission.code, "VERIFICATION_BUDGET_EXHAUSTED");
  assert.equal(result.budget.paused, false); assert.equal(f.interrupts.length, 0);
  await assert.rejects((f.service.execute(f.metadata, f.input("run:2"))), { code: "VERIFICATION_BUDGET_EXHAUSTED" });
  await assert.rejects((f.service.execute(f.metadata, f.input("run:3"))), { code: "VERIFICATION_BUDGET_EXHAUSTED" });
  assert.equal(f.calls.length, 1);
  assert.equal(f.store.selectAll("SELECT * FROM session_items WHERE id LIKE 'verification-budget:%'").length, 1);
  await f.drainEffects();
  assert.deepEqual(f.interrupts, [f.sessionId]);
});

test("failed final output is returned before interruption; extending is idempotent and task-scoped", async t => {
  const f = await fixture(t, { run: async () => { throw Object.assign(new Error("failed"), { code: 1, stdout: "assertion failure" }); } });
  (await f.service.setDefault(1));
  const result = await f.service.execute(f.metadata, f.input("run:1"));
  assert.equal(result.results[0].stdout, "assertion failure"); assert.equal(result.budget.paused, true);
  assert.equal(f.interrupts.length, 0);
  (await assert.rejects(async () => (await f.service.extend("other", "instruction:1", { requestId: "extend:1" })), { code: "VERIFICATION_NOT_FOUND" }));
  assert.equal((await f.service.extend(f.task.id, "instruction:1", { requestId: "extend:1" })).limit, 2);
  assert.equal((await f.service.extend(f.task.id, "instruction:1", { requestId: "extend:1" })).limit, 2);
  (await assert.rejects(async () => (await f.service.extend(f.task.id, "instruction:1", { requestId: "extend:1", amount: 2 })), { code: "VERIFICATION_REQUEST_CONFLICT" }));
});

test("simultaneous calls cannot consume the last slot twice", async t => {
  let finish, entered; const started = new Promise(resolve => { entered = resolve; });
  const f = await fixture(t, { run: () => { entered(); return new Promise(resolve => { finish = resolve; }); } });
  (await f.service.setDefault(1));
  const first = f.service.execute(f.metadata, f.input("run:1"));
  await started;
  assert.equal((await f.service.inspect(f.metadata)).admission.code, "VERIFICATION_ALREADY_RUNNING");
  await assert.rejects((f.service.execute(f.metadata, f.input("run:2"))), { code: "VERIFICATION_ALREADY_RUNNING" });
  finish({ stdout: "ok", stderr: "" }); await first;
  assert.equal((await f.service.read("instruction:1")).used, 1);
});

test("invalid scope, incomplete development, and invalid commands spend nothing", async t => {
  const f = await fixture(t);
  await assert.rejects((f.service.execute({ ...f.metadata, binding: null }, f.input("r"))));
  await assert.rejects((f.service.execute(f.metadata, { ...f.input("r"), developmentComplete: false })), { code: "DEVELOPMENT_NOT_FINISHED" });
  await assert.rejects((f.service.execute(f.metadata, { ...f.input("r"), commands: [] })), { code: "VERIFICATION_COMMANDS_INVALID" });
  assert.equal((await f.service.list(f.task.id)).length, 0);
});

test("missing execution binding is reported separately from a budget block", async t => {
  const f = await fixture(t);
  f.store.db.run("UPDATE agent_operations SET status='completed' WHERE task_id='instruction:1'");
  const result = (await f.service.inspect(f.metadata));
  assert.equal(result.currentState, null);
  assert.equal(result.admission.code, "VERIFICATION_INSTRUCTION_UNAVAILABLE");
  await assert.rejects((f.service.execute(f.metadata, f.input("no-binding"))), { code: result.admission.code });
  assert.equal(f.calls.length, 0);
});

test("verification cannot charge an instruction that changed during workspace lookup", async t => {
  const f = await fixture(t);
  const original = { ...(await f.service.current(f.metadata)), instructionId: "original:instruction" };
  (await f.service.reserve(original, "original:run"));
  (await f.service.finish(original.instructionId, "original:run", "passed"));
  f.service.workingDirectory = async () => {
    f.store.updateAgentTask("instruction:1", { source: { verificationContinuation: { instructionId: original.instructionId } } });
    return "/tmp";
  };

  await assert.rejects((f.service.execute(f.metadata, f.input("new:run"))), { code: "VERIFICATION_EXECUTION_CHANGED" });
  assert.equal((await f.service.read("instruction:1")), null);
  assert.equal((await f.service.read(original.instructionId)).used, 1);
  assert.equal(f.calls.length, 0);
});

test("known spawn failure refunds while interrupted or unknown execution remains charged", async t => {
  const f = await fixture(t, { run: async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); } });
  const result = await f.service.execute(f.metadata, f.input("run:1"));
  assert.equal(result.budget.used, 0);
  const scope = (await f.service.current(f.metadata));
  (await f.service.reserve(scope, "uncertain")); (await f.service.recover());
  assert.equal((await f.service.read(scope.instructionId)).used, 1);
  assert.equal((await f.service.reserve(scope, "uncertain")).launch, false);
});

test("SQLite reopen preserves charges and existing limits despite changed defaults", async t => {
  const dir = await mkdtemp(join(tmpdir(), "corptie-budget-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "budget.sqlite"), f = await fixture(t, { dbPath: path });
  await f.service.execute(f.metadata, f.input("run:1")); (await f.service.setDefault(7));
  const reopened = new CorptieStore({ dbPath: path, configPath: "/unused-budget-reopened", manageProcessEnvironment: false });
  await reopened.initialize({ resolveDataPath: false }); t.after(() => reopened.close());
  const service = new VerificationBudgetService({ store: projectWorkspaceTestStore(reopened) });
  assert.equal((await service.read("instruction:1")).used, 1); assert.equal((await service.read("instruction:1")).limit, 3);
  assert.equal((await service.defaultLimit()), 7);
});

test("Codex, Claude, and OpenClacky share the exact entry contract", async t => {
  for (const provider of ["codex-app-server", "claude-agent-sdk", "openclacky"]) {
    const f = await fixture(t, { provider });
    const result = await callVerificationBudgetTool(f.service, { context: f.metadata, arguments: { action: "run", ...f.input("r") } });
    assert.equal(result.budget.used, 1); assert.match(result.budget.limitation, /绕过/);
  }
  const validate = new Ajv({ strict: false }).compile(verificationBudgetDynamicTools[0].inputSchema);
  assert.equal(validate({ action: "get" }), true); assert.equal(validate({ action: "run" }), false);
  assert.equal(validate({ action: "extend", amount: 100 }), false);
});

test("desktop mutations require user transport and preview stays read-only", async t => {
  const f = await fixture(t); await f.service.execute(f.metadata, f.input("run:1"));
  const response = (headers, preview) => new Promise(resolve => {
    handleVerificationBudgetHttp({ request: { method: "POST", headers, socket: { remoteAddress: "127.0.0.1" } }, response: {},
      url: new URL(`http://localhost/tasks/${encodeURIComponent(f.task.id)}/verification-budgets/instruction%3A1/extend`), service: f.service,
      readJson: async () => ({ requestId: "local-extend" }), sendJson: (_response, status, value) => resolve({ status, value }), preview });
  });
  assert.equal((await response({ "x-corptie-agent-id": "agent" }, false)).status, 403);
  assert.equal((await response({}, true)).status, 403);
  assert.equal((await response({}, false)).status, 200);
});

test("child dispatches use the parent's original operation budget and queued work sees exhaustion", async t => {
  const f = await fixture(t); (await f.service.setDefault(1));
  await f.service.execute(f.metadata, f.input("r"));
  f.store.db.run(`INSERT INTO task_coordination_dispatches(dispatch_id,source_session_id,parent_task_id,source_role_id,
    idempotency_key,request_json,runtime_json,mode_at_admission,operation_id,source_turn_id,created_at,updated_at)
    VALUES('dispatch:child',?,?,?,'child','{}','{}',0,'child:operation','turn:1','2026-11-01','2026-11-01')`,
  [f.logical.logicalSessionId, f.task.id, f.agent.agentId]);
  f.store.enqueueAgentTask({ taskId: "child:operation", agentId: f.agent.agentId, sessionId: f.sessionId,
    kind: "collaboration", priority: 0, text: "Child", source: { coordinationDispatchId: "dispatch:child" } });
  const raw = f.store.selectOne("SELECT * FROM agent_operations WHERE task_id='child:operation'");
  assert.equal((await f.service.operationRoot(raw)).instructionId, "instruction:1");
  const scope = (await f.service.operationRoot(raw));
  assert.equal((await f.service.stateForOperation("child:operation")).instructionId, "instruction:1");
  assert.equal((await f.service.stateForOperation("child:operation")).admission.reason, "exhausted");
  (await assert.rejects(async () => (await f.service.reserve(scope, "child:run")), { code: "VERIFICATION_BUDGET_EXHAUSTED" }));
  (await f.service.stop(f.task.id, "instruction:1")); assert.equal((await f.service.operationPaused("child:operation")), true);
  assert.equal((await f.service.stateForOperation("child:operation")).admission.code, "VERIFICATION_STOPPED_BY_USER");
  (await f.service.extend(f.task.id, "instruction:1", { requestId: "more" })); assert.equal((await f.service.operationPaused("child:operation")), true);
});

test("an interrupted verification aborts only its own executor", async t => {
  let started; const start = new Promise(resolve => { started = resolve; });
  const f = await fixture(t, { run: async (_file, _args, { signal }) => {
    started(); return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { code: "ABORT_ERR" }))));
  } });
  const execution = f.service.execute(f.metadata, f.input("r")); await start;
  (await f.service.cancelSession("other")); assert.equal(f.service.active.size, 1);
  (await f.service.cancelSession(f.sessionId));
  const result = await execution; assert.equal(result.results[0].reason, "ABORT_ERR"); assert.equal(result.budget.used, 1);
});

test("simple continue reuses the budget, independent user instruction does not", async t => {
  const f = await fixture(t); await f.service.execute(f.metadata, f.input("r"));
  const original = f.store.selectOne("SELECT * FROM agent_operations WHERE task_id='instruction:1'");
  const later = { ...original, task_id: "next", created_at: "2099-01-01", text: "继续" };
  assert.equal((await f.service.operationRoot(later)).instructionId, "instruction:1");
  assert.equal((await f.service.operationRoot({ ...later, text: "Implement an unrelated feature" })).instructionId, "next");
  f.store.db.run("UPDATE verification_budgets SET pause_reason='recovery_unknown' WHERE instruction_id='instruction:1'");
  f.store.enqueueAgentTask({ taskId: "follow-up", sessionId: f.sessionId, agentId: f.agent.agentId,
    kind: "user", priority: 0, text: "查看回收进度", source: { type: "desktop" } });
  f.store.enqueueAgentTask({ taskId: "continue-after-follow-up", sessionId: f.sessionId, agentId: f.agent.agentId,
    kind: "user", priority: 0, text: "继续", source: { type: "desktop" } });
  assert.equal((await f.service.operationRoot(later)).instructionId, "follow-up");
  assert.equal(await f.service.operationBlock("continue-after-follow-up"), null);
  assert.equal((await f.service.operationBlock("instruction:1")).code, "VERIFICATION_OUTCOME_UNKNOWN");
});

test("paired budget API authenticates, scopes the task, and deduplicates user extensions", async t => {
  const f = await fixture(t); await f.service.execute(f.metadata, f.input("r"));
  const dir = await mkdtemp(join(tmpdir(), "budget-device-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const authority = new ClientDeviceAuthority(dir); await authority.initialize();
  const invite = authority.invite(), claim = authority.claim({ ...invite, name: "BudgetPhone" });
  authority.approve(invite.pairingId, true); const credentials = await authority.exchange(claim);
  const gateway = new ClientDeviceGateway(authority, { verificationBudgetService: f.service });
  const server = createServer((req, res) => gateway.handle(req, res));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const url = `http://127.0.0.1:${server.address().port}/client/v1/tasks/${encodeURIComponent(f.task.id)}/verification-budgets`;
  assert.equal((await fetch(url)).status, 401);
  const headers = { authorization: `Bearer ${credentials.accessToken}`, "content-type": "application/json" };
  assert.equal((await (await fetch(url, { headers })).json()).budgets.length, 1);
  const extension = `${url}/instruction%3A1/extend`, init = { method: "POST", headers, body: JSON.stringify({ requestId: "same-request", amount: 1 }) };
  assert.equal((await (await fetch(extension, init)).json()).budget.limit, 4);
  assert.equal((await (await fetch(extension, init)).json()).budget.limit, 4);
  assert.equal((await fetch(extension, { ...init, headers: { ...headers, "x-corptie-agent-id": "spoof" } })).status, 403);
  await authority.revoke(credentials.deviceId);
  assert.equal((await fetch(url, { headers })).status, 401);
});

test("same-millisecond receipts preserve admission order and the final passing result", async t => {
  const f = await fixture(t); (await f.service.setDefault(2));
  const scope = (await f.service.current(f.metadata));
  (await f.service.reserve(scope, "z-first")); (await f.service.finish(scope.instructionId, "z-first", "failed"));
  (await f.service.reserve(scope, "a-last")); (await f.service.finish(scope.instructionId, "a-last", "passed"));
  f.store.db.run("UPDATE verification_budget_charges SET created_at='2026-01-01'");
  assert.equal((await f.service.read(scope.instructionId)).paused, false);
  assert.deepEqual((await f.service.read(scope.instructionId)).runs.map(run => run.execution_id), ["z-first", "a-last"]);
});

test("child UI includes both parent-shared and independently instructed child budgets", async t => {
  const f = await fixture(t); await f.service.execute(f.metadata, f.input("parent:run"));
  const child = f.store.createTask({ projectId: f.project.id, parentTaskId: f.task.id, mainAgentId: f.agent.agentId, title: "Child_budget" });
  (await f.service.reserve({ instructionId: "child:user", taskId: child.id, sessionId: f.logical.logicalSessionId }, "child:run"));
  assert.equal((await f.service.list(child.id)).length, 2);
  assert.equal((await f.service.list(f.task.id)).length, 1);
});

test("the entry executes a real local process and returns its actual output", async t => {
  const f = await fixture(t, { run: promisify(execFile) });
  const result = await f.service.execute(f.metadata, { ...f.input("native"), commands: [
    { file: process.execPath, args: ["-e", "process.stdout.write('verification-entry-ok')"] }
  ] });
  assert.equal(result.results[0].stdout, "verification-entry-ok");
  assert.equal(result.budget.runs[0].status, "passed");
});


test("budget is off by default and records more than three rounds without pausing", async t => {
  const f=await fixture(t);
  assert.equal((await f.service.defaultEnabled()),false);
  for(let n=0;n<5;n++)await f.service.execute(f.metadata,f.input(`run:${n}`));
  const budget=(await f.service.read('instruction:1'));
  assert.equal(budget.enabled,false);assert.equal(budget.used,5);assert.equal(budget.remaining,null);
  assert.equal(budget.status,'disabled');assert.deepEqual((await f.service.pendingNotices()),[]);
  assert.equal(f.interrupts.length,0);
});

test("policy is frozen at instruction admission; explicit control changes current instruction",async t=>{
  const f=await fixture(t);
  (await f.service.capturePolicy(f.store.getAgentTask('instruction:1')));
  const revision=(await f.service.snapshot(f.logical.logicalSessionId)).revision;
  (await f.service.updatePolicy(f.logical.logicalSessionId,{enabled:true,limit:1}));
  assert.notEqual((await f.service.snapshot(f.logical.logicalSessionId)).revision,revision);
  await f.service.execute(f.metadata,f.input('first'));
  assert.equal((await f.service.read('instruction:1')).enabled,false);
  await f.service.control(f.logical.logicalSessionId,{action:'configure',instructionId:'instruction:1',enabled:true,limit:2},{requestId:'config'});
  assert.equal((await f.service.read('instruction:1')).remaining,1);
});

test("pause produces one typed card and stable native notice; list state clears after extension",async t=>{
  const f=await fixture(t,{run:async()=>{throw Object.assign(new Error('failed'),{code:1,stdout:'original output'});}});
  (await f.service.setDefault(1));const before=f.store.stateRevision();
  const result=await f.service.execute(f.metadata,f.input('failure'));
  assert.equal(result.results[0].stdout,'original output');assert.equal(result.budget.pauseReason,'budget');
  assert.ok(f.store.stateRevision()>before);
  const item=f.store.selectOne("SELECT * FROM session_items WHERE id LIKE 'verification-budget:%'");
  assert.equal(JSON.parse(item.raw_metadata_json).coordinationEvent.kind,'verification_budget');
  const notice=(await f.service.pendingNotices())[0];assert.equal(notice.instructionId,'instruction:1');
  assert.equal((await f.service.pendingNotices())[0].id,notice.id);
  assert.ok((await f.service.pausedForSession(f.logical.logicalSessionId)));
  (await f.service.extend(f.task.id,'instruction:1',{requestId:'only-add',amount:1}));
  assert.ok((await f.service.pausedForSession(f.logical.logicalSessionId)));
  assert.equal((await f.service.read('instruction:1')).resumeRequested,false);
  (await f.service.extend(f.task.id,'instruction:1',{requestId:'add-continue',amount:1,resume:true}));
  assert.equal((await f.service.pausedForSession(f.logical.logicalSessionId)),null);
  assert.deepEqual((await f.service.pendingNotices()),[]);assert.equal((await f.service.read('instruction:1')).resumeRequested,true);
});

test("add and continue waits for original terminal state, queues once, and survives retry",async t=>{
  const f=await fixture(t,{run:async()=>{throw Object.assign(new Error('failed'),{code:1});}});
  (await f.service.setDefault(1));await f.service.execute(f.metadata,f.input('failed'));
  const resumed=()=>f.store.listAgentTasksForSession(f.sessionId).filter(operation=>operation.source?.verificationContinuation?.instructionId==='instruction:1');
  const input={action:'extend',instructionId:'instruction:1',amount:3,resume:true};
  await f.service.control(f.logical.logicalSessionId,input,{requestId:'same'});
  assert.equal(resumed().length,0);assert.equal((await f.service.read('instruction:1')).resumeRequested,true);
  f.store.updateAgentTask('instruction:1',{status:'completed'});
  await f.service.resumeBudget('instruction:1');
  await f.service.control(f.logical.logicalSessionId,input,{requestId:'same'});
  assert.equal(resumed().length,1);assert.equal((await f.service.read('instruction:1')).limit,4);
  assert.equal((await f.service.operationRoot(f.store.selectOne('SELECT * FROM agent_operations WHERE task_id=?',[resumed()[0].taskId]))).instructionId,'instruction:1');
});

test("continuation admission rolls back its identity when mailbox acceptance fails",async t=>{
  const f=await fixture(t,{run:async()=>{throw Object.assign(new Error('failed'),{code:1});}});
  (await f.service.setDefault(1));await f.service.execute(f.metadata,f.input('failed'));
  f.store.updateAgentTask('instruction:1',{status:'completed'});
  f.store.db.run("CREATE TRIGGER reject_test_budget_mailbox BEFORE INSERT ON session_mailbox_messages BEGIN SELECT RAISE(ABORT,'queue unavailable'); END;");
  await assert.rejects((f.service.control(f.logical.logicalSessionId,{action:'extend',instructionId:'instruction:1',amount:1,resume:true},{requestId:'retry'})));
  let budget=(await f.service.read('instruction:1'));assert.equal(budget.limit,1);assert.equal(budget.resumeRequested,false);assert.deepEqual(budget.resumeOperationIds,[]);
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).filter(operation=>operation.taskId.startsWith('verification-resume:')).length,0);
  f.store.db.run('DROP TRIGGER reject_test_budget_mailbox');
  await f.service.control(f.logical.logicalSessionId,{action:'extend',instructionId:'instruction:1',amount:1,resume:true},{requestId:'retry'});
  assert.equal((await f.service.read('instruction:1')).resumeOperationIds.length,1);
});

test("adding budget never resumes explicit stop, unknown outcome, or user cancellation",async t=>{
  for(const mode of ['user','unknown','cancelled']){
    const f=await fixture(t,{run:async()=>{throw Object.assign(new Error('failed'),{code:1});}});
    (await f.service.setDefault(1));await f.service.execute(f.metadata,f.input('failed'));
    if(mode==='user')(await f.service.stop(f.task.id,'instruction:1'));
    if(mode==='unknown')f.store.db.run("UPDATE verification_budgets SET pause_reason='recovery_unknown' WHERE instruction_id='instruction:1'");
    f.store.updateAgentTask('instruction:1',{status:'cancelled',cancellation:{actor:'user',reason:'USER_STOP'}});
    const launches=()=>f.store.listAgentTasksForSession(f.sessionId).filter(operation=>operation.taskId.startsWith('verification-resume:')).length;
    await f.service.control(f.logical.logicalSessionId,{action:'extend',instructionId:'instruction:1',amount:1,resume:true},{requestId:'more'});
    assert.equal(launches(),0);
    if(mode!=='cancelled')assert.equal((await f.service.read('instruction:1')).pauseReason,mode==='user'?'user':'recovery_unknown');
  }
});

test("verification history is cursor-paged, scope checked, and contains no output copies",async t=>{
  const f=await fixture(t);for(let n=0;n<25;n++)await f.service.execute(f.metadata,f.input(`run:${n}`));
  const budget=(await f.service.read('instruction:1'));assert.equal(budget.runs.length,20);assert.equal(budget.runsHasMore,true);
  const page=(await f.service.records(f.task.id,'instruction:1',budget.nextRunCursor));
  assert.equal(page.runs.length,5);assert.equal(page.hasMore,false);
  assert.equal(page.runs[0].executionId,'run:4');assert.equal(page.runs[4].executionId,'run:0');
  assert.equal(page.runs[0].stdout,undefined);
  (await assert.rejects(async ()=>(await f.service.records('foreign','instruction:1')),{code:'VERIFICATION_NOT_FOUND'}));
  (await assert.rejects(async ()=>(await f.service.records(f.task.id,'instruction:1','-1')),{code:'VERIFICATION_CURSOR_INVALID'}));
});

test("native performance card exposes strict user controls before any turn exists",async t=>{
  const f=await fixture(t);
  const {nativeBusinessModuleCard}=await import('../src/application/detailNativeBusinessProjection.mjs');
  const {verificationPerformanceSchema}=await import('../src/application/verificationPerformanceContract.mjs');
  const verification=(await f.service.snapshot(f.logical.logicalSessionId));
  assert.equal(verification.policy.enabled,false);assert.deepEqual(verification.budgets,[]);
  const validate=new Ajv({strict:false}).compile(verificationPerformanceSchema);
  assert.equal(validate(verification),true,JSON.stringify(validate.errors));
  await f.service.execute(f.metadata,f.input('run'));
  assert.equal(validate((await f.service.snapshot(f.logical.logicalSessionId))),true,JSON.stringify(validate.errors));
  const card=nativeBusinessModuleCard('turn',{data:{verification}},{editors:true});
  assert.equal(card.data.turnId,null);assert.ok(card.actions.some(a=>a.operation==='verification.control'));
});


test("follow-up budget lookup exposes the extended original instead of treating null as exhausted",async t=>{
  const f=await fixture(t);(await f.service.setDefault(1));
  await f.service.execute(f.metadata,f.input('original:run'));
  (await f.service.extend(f.task.id,'instruction:1',{requestId:'user:more',amount:1}));
  f.store.updateAgentTask('instruction:1',{status:'completed'});
  f.store.enqueueAgentTask({taskId:'question:budget',sessionId:f.sessionId,agentId:f.agent.agentId,kind:'user',priority:0,text:'我已经追加了预算，看起来你感知不到',source:{type:'desktop'}});
  f.store.claimAgentTask('question:budget');
  const result=(await callVerificationBudgetTool(f.service,{context:f.metadata,arguments:{action:'get',executionId:'original:run'}}));
  assert.equal(result.instructionId,'question:budget');assert.equal(result.budget,null);
  assert.equal(result.currentState.status,'not_started');assert.equal(result.currentState.used,0);
  assert.equal(result.currentState.remaining,1);
  assert.equal(result.relatedBudgets[0].instructionId,'instruction:1');
  assert.equal(result.relatedBudgets[0].limit,2);assert.equal(result.relatedBudgets[0].used,1);assert.equal(result.relatedBudgets[0].remaining,1);
  assert.equal(result.executionReceipt.status,'found');assert.equal(result.executionReceipt.matches[0].budget.remaining,1);
  assert.deepEqual(result.admission,{canStart:true,reason:"within_limit",code:null});
  assert.equal(result.currentState.instructionId,"question:budget");
  assert.equal((await f.service.current(f.metadata)).instructionId,'question:budget');
  assert.equal(f.store.selectOne('SELECT COUNT(*) n FROM verification_budgets').n,1);
});

test("historical receipt lookup is ancestry scoped and never chooses between duplicate execution IDs",async t=>{
  const f=await fixture(t);await f.service.execute(f.metadata,f.input('shared-id'));
  const foreign=f.store.createTask({projectId:f.project.id,title:'Other',mainAgentId:f.agent.agentId});
  (await f.service.reserve({instructionId:'foreign:i',taskId:foreign.id,sessionId:f.logical.logicalSessionId},'foreign:run'));
  (await f.service.finish('foreign:i','foreign:run','passed'));
  let result=(await f.service.inspect(f.metadata,{executionId:'foreign:run'}));
  assert.equal(result.executionReceipt.status,'not_found');assert.deepEqual(result.executionReceipt.matches,[]);
  (await f.service.reserve({instructionId:'second:i',taskId:f.task.id,sessionId:f.logical.logicalSessionId},'shared-id'));
  (await f.service.finish('second:i','shared-id','passed'));
  result=(await f.service.inspect(f.metadata,{executionId:'shared-id'}));
  assert.equal(result.executionReceipt.status,'ambiguous');assert.equal(result.executionReceipt.matches.length,2);
  assert.equal(result.instructionId,'instruction:1');
});

test("fresh host budget context is non-reusable, sees increments, and never initializes another ledger",async t=>{
  const f=await fixture(t);(await f.service.setDefault(1));await f.service.execute(f.metadata,f.input('r'));
  const before=(await f.service.contextForSession(f.logical.logicalSessionId));
  assert.equal(before.contextReusable,false);assert.match(before.prompt,/"remaining":0/);
  (await f.service.extend(f.task.id,'instruction:1',{requestId:'more',amount:3}));
  const after=(await f.service.contextForSession(f.logical.logicalSessionId));
  assert.match(after.prompt,/"remaining":3/);assert.notEqual(before.prompt,after.prompt);
  assert.equal((await f.service.read('instruction:1')).used,1);
  assert.equal(f.store.selectOne('SELECT COUNT(*) n FROM verification_budgets').n,1);
});


test("pre-dispatch budget pause publishes a card without a model and resumes the exact queued message once",async t=>{
  const f=await fixture(t);(await f.service.setDefault(1));await f.service.execute(f.metadata,f.input('last-pass'));
  f.store.updateAgentTask('instruction:1',{status:'completed'});
  f.store.enqueueAgentTask({taskId:'continue:queued',sessionId:f.sessionId,agentId:f.agent.agentId,kind:'user',priority:0,text:'继续',source:{type:'desktop'}});
  const block=(await f.service.operationBlock('continue:queued'));assert.equal(block.code,'VERIFICATION_BUDGET_EXHAUSTED');
  const paused=f.store.updateAgentTask('continue:queued',{source:{type:'desktop',dispatchBlock:{...block,kind:'paused',message:'预算用尽'}}});
  const wakes=()=>f.store.selectOne("SELECT COUNT(*) n FROM event_outbox WHERE topic='coordination-effects:v1' AND event_type='queue.wake' AND json_extract(payload_json,'$.input.operationId')='continue:queued'").n;
  await f.service.notifyOperationPaused(paused);await f.service.notifyOperationPaused(paused);
  assert.equal(f.store.selectAll("SELECT id FROM session_items WHERE session_id=? AND id LIKE 'verification-budget:%'",[f.sessionId]).length,1);
  assert.equal(f.store.getAgentTask('continue:queued').status,'queued');assert.equal(wakes(),0);
  const fields={action:'extend',instructionId:'instruction:1',amount:1,resume:true};
  await f.service.control(f.logical.logicalSessionId,fields,{requestId:'resume:same'});
  await f.service.control(f.logical.logicalSessionId,fields,{requestId:'resume:same'});
  assert.equal(wakes(),1);assert.equal((await f.service.operationBlock('continue:queued')),null);
  assert.equal(f.store.getAgentTask('continue:queued').source.dispatchBlock,undefined);
  assert.deepEqual((await f.service.read('instruction:1')).resumeOperationIds,[]);
});


test("a queued continuation takes precedence over creating another continuation for the same running Session",async t=>{
  const f=await fixture(t);(await f.service.setDefault(1));await f.service.execute(f.metadata,f.input('last'));
  const originalSource=f.store.getAgentTask('instruction:1').source;
  f.store.enqueueAgentTask({taskId:'continue:q',sessionId:f.sessionId,agentId:f.agent.agentId,kind:'user',priority:0,text:'继续',source:{type:'desktop'}});
  await f.service.notifyOperationPaused(f.store.getAgentTask('continue:q'));
  const wakes=()=>f.store.selectOne("SELECT COUNT(*) n FROM event_outbox WHERE topic='coordination-effects:v1' AND event_type='queue.wake' AND json_extract(payload_json,'$.input.operationId')='continue:q'").n;
  await f.service.control(f.logical.logicalSessionId,{action:'extend',instructionId:'instruction:1',amount:1,resume:true},{requestId:'more'});
  assert.equal(wakes(),1);assert.equal((await f.service.read('instruction:1')).resumeRequested,false);
  f.store.updateAgentTask('instruction:1',{status:'completed',source:originalSource});
  await f.service.resumeBudget('instruction:1');
  assert.deepEqual((await f.service.read('instruction:1')).resumeOperationIds,[]);
});

test('a user can switch a child shared current budget without changing parent defaults or resetting use',async t=>{
 const f=await fixture(t);await f.service.execute(f.metadata,f.input('round:before-toggle'));
 const child=f.store.createTask({projectId:f.project.id,title:'Child_budget_switch',mainAgentId:f.agent.agentId,parentTaskId:f.task.id});
 f.store.createSession({id:'provider:child-budget',agentId:f.agent.agentId,provider:'codex-app-server',projectId:f.project.id,taskId:child.id,sessionKind:'worker'});
 f.store.createLogicalSessionRoute({logicalSessionId:'logical:child-budget',legacySessionId:'provider:child-budget',providerId:'codex-app-server',providerThreadId:'child-budget',providerSessionId:'provider:child-budget',boundCwd:'/tmp',sessionName:'Child'});
 const before=(await f.service.snapshot('logical:child-budget'));assert.equal(before.policyEditable,false);assert.equal(before.budgets[0].instructionId,'instruction:1');
 await f.service.control('logical:child-budget',{action:'configure',instructionId:'instruction:1',enabled:true,limit:3},{requestId:'switch:on'});
 assert.equal((await f.service.read('instruction:1')).enabled,true);assert.equal((await f.service.read('instruction:1')).used,1);assert.equal((await f.service.policy(f.logical.logicalSessionId)).enabled,false);
 await f.service.control('logical:child-budget',{action:'configure',instructionId:'instruction:1',enabled:false,limit:3},{requestId:'switch:off'});
 assert.equal((await f.service.read('instruction:1')).enabled,false);assert.equal((await f.service.read('instruction:1')).used,1);
});
