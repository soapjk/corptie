import { migrateWorkerFixture } from "./helpers/sessionIdentityFixture.mjs";
import { prepareLegacySchemaFixture } from "./helpers/legacySchemaFixture.mjs";
import { sessionToolTestContext } from "./helpers/sessionToolTestAuthority.mjs";
import test from "node:test";
import { ExecutionChecklistService as ChecklistDatabaseService } from "../src/application/executionChecklistService.mjs";
import assert from "node:assert/strict";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { AsyncExecutionChecklistService as ExecutionChecklistService } from "../src/application/asyncCoordinationServices.mjs";
import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";
import { CoordinationEffectDispatcher } from "../src/application/coordinationEffectDispatcher.mjs";
import { createRepositoryWorktreeStatusReader } from "../src/application/repositoryWorktreeStatusReader.mjs";
import { VerificationBudgetService } from "../src/application/verificationBudgetService.mjs";
import { CoordinationReadService } from "../src/application/coordinationReadService.mjs";
import { verificationBudgetDynamicTools, callVerificationBudgetTool } from "../src/application/verificationBudgetDynamicTools.mjs";
import { handleVerificationBudgetHttp } from "../src/application/verificationBudgetHttpApi.mjs";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Ajv from "ajv";
import { createServer } from "node:http";
import { ClientDeviceAuthority } from "../src/application/clientDeviceAuthority.mjs";
import { ClientDeviceGateway } from "../src/application/clientDeviceGateway.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

async function fixture(t, { provider = "codex-app-server", dbPath = ":memory:", run, migrated = false } = {}) {
  const directory = dbPath === ":memory:" ? await mkdtemp(join(tmpdir(), "corptie-verification-worker-")) : null;
  dbPath = directory ? join(directory, "db.sqlite") : dbPath;
  const store = new CorptieStore({ dbPath, configPath: join(dirname(dbPath), "config.json"), dataRoot: dirname(dbPath), manageProcessEnvironment: false });
  t.after(async () => { await store.close(); if (directory) await rm(directory, { recursive: true, force: true }); });
  await store.initialize({ resolveDataPath: false, initializeRuntimeIndexes: false, performMigrations: !migrated });
  const namedStore = projectWorkspaceTestStore(store);
  let agent, project, task, sessionId;
  if (migrated) {
    sessionId = "public:budget";
    ({ agent, project, task } = migrateWorkerFixture(store, { sessionId, provider, turnId: "turn:1" }));
  } else {
    agent = store.createAgent({ name: "BudgetWorker" });
    project = await new ProjectApplicationService({ store: namedStore }).createProject({ name: "Budget", contributorAgentIds: [agent.agentId] });
    task = store.createWorkerSession({ projectId: project.id, title: "Budget_task", mainAgentId: agent.agentId });
    sessionId = task.id;
    store.createSession({ id: sessionId, agentId: agent.agentId, title: "Budget", provider, projectId: project.id,
      workerSessionId: task.id, raw: { activeTurnId: "turn:1" }, sessionKind: "worker" });
  }
  store.createLogicalSessionRoute({ logicalSessionId: task.id, legacySessionId: sessionId, providerThreadId: "budget", providerSessionId: "provider:budget",
    providerId: provider, boundCwd: "/tmp", sessionName: "Budget" });
  const logical = store.getLogicalSessionByLegacySessionId(sessionId);
  store.enqueueAgentTask({ operationId: "instruction:1", agentId: agent.agentId, sessionId, kind: "user", priority: 0,
    text: "Implement", source: { type: "desktop", messageId: "instruction:1" } });
  store.claimAgentTask("instruction:1");
  store.db.run("UPDATE agent_operations SET target_turn_id='turn:1' WHERE operation_id='instruction:1'");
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
  const f = await fixture(t, { migrated: true });
  const first = await f.service.execute(f.metadata, f.input("run:1"));
  assert.equal(first.results[0].stdout, "passed"); assert.equal(first.budget.used, 1);
  assert.equal(first.budget.workerSessionId,f.task.id);
  assert.equal(first.budget.instructionId,f.logical.logicalSessionId);
  assert.notEqual(f.task.id,f.sessionId);
  const charge=f.store.selectOne("SELECT instruction_id,operation_id,executor_session_id,executor_worker_session_id FROM verification_budget_charges");
  assert.deepEqual({...charge},{instruction_id:f.task.id,operation_id:"instruction:1",
    executor_session_id:f.logical.logicalSessionId,executor_worker_session_id:f.task.id});
  f.service.workingDirectory = () => assert.fail("a receipt must not resolve the working directory");
  const retry = await f.service.execute(f.metadata, { ...f.input("run:1"), commands: [{ file: "changed", args: [] }] });
  assert.equal(retry.launch, false); assert.equal(f.calls.length, 1);
  assert.equal(f.store.selectOne("SELECT * FROM verification_budget_charges").stdout, undefined);
});

test("long verification detaches, uses the original receipt and delivers output without a second charge", async t => {
  const command = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let launched = 0;
  const f = await fixture(t, { run: () => { launched++; entered.resolve(); return command.promise; } });
  const executionId = "slow";
  const query = () => callVerificationBudgetTool(f.service, { context: f.metadata, arguments: { action: "get", executionId } });
  const submit = () => callVerificationBudgetTool(f.service, { context: f.metadata,
    arguments: { action: "run", ...f.input(executionId) } }, { waitMs: 150 });
  const original = f.service.execute.bind(f.service);
  let completion;
  f.service.execute = (...args) => (completion = original(...args));
  const keepAlive = setTimeout(() => command.resolve({ stdout: "too late", stderr: "" }), 5000);
  t.after(() => clearTimeout(keepAlive));
  // Start the detach deadline after the Worker has actually entered the command.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = submit();
  await entered.promise;
  t.mock.timers.tick(150);
  const receipt = await pending;
  t.mock.timers.reset();
  assert.equal(receipt.executionId, executionId);
  assert.equal(receipt.executionReceipt.matches[0].status, "running");
  assert.equal((await query()).results, undefined);
  const finished = completion;
  assert.equal((await submit()).launch, false);
  command.resolve({ stdout: "original output", stderr: "" });
  await finished;
  const result = await query();
  assert.equal(result.executionReceipt.matches[0].status, "passed");
  assert.equal(result.results[0].stdout, "original output");
  assert.equal(result.budget.used, 1);
  assert.equal(launched, 1);
  assert.equal(f.store.selectOne("SELECT * FROM verification_budget_charges").stdout, undefined);
  const revoked = { ...f.metadata, revalidate: () => { throw new Error("revoked"); } };
  await assert.rejects(callVerificationBudgetTool(f.service, { context: revoked, arguments: { action: "get", executionId } }), /revoked/);
});

test("verification reads the executor's bound child directory when the session summary points at the parent", async t => {
  const f = await fixture(t, { run: promisify(execFile) });
  const parent = await mkdtemp(join(tmpdir(), "verification-parent-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const child = join(parent, "child");
  await mkdir(child);
  await writeFile(join(parent, "marker"), "parent");
  await writeFile(join(child, "marker"), "child");
  const reader = createRepositoryWorktreeStatusReader({
    requireSessionReference: async id => {
      assert.equal(id, f.sessionId);
      return { sessionId: id, logicalSessionId: "logical:child", metadata: { session: { cwd: parent } } };
    },
    store: { getLogicalSession: async () => ({ activeBinding: { boundCwd: child } }) }
  });
  f.service.workingDirectory = reader.projectWorkingDirectoryForSession;
  const receipt = await f.service.execute(f.metadata, { ...f.input("bound-cwd"), commands: [
    { file: process.execPath, args: ["-e", "process.stdout.write(require('node:fs').readFileSync('marker'))"] }
  ] });
  assert.equal(receipt.results[0].stdout, "child");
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
  assert.deepEqual((await coordination.execute({ sessionId: f.sessionId, logicalSessionId: f.logical.logicalSessionId, bindingId: f.logical.activeBinding.bindingId }, f.task.id, { tool: "read_execution", workerSessionId: f.task.id })).verification, state);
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

test("failed final output is returned before interruption; extending is idempotent and worker-scoped", async t => {
  const f = await fixture(t, { run: async () => { throw Object.assign(new Error("failed"), { code: 1, stdout: "assertion failure" }); } });
  (await f.service.setDefault(1));
  const result = await f.service.execute(f.metadata, f.input("run:1"));
  assert.equal(result.results[0].stdout, "assertion failure"); assert.equal(result.budget.paused, true);
  assert.equal(f.interrupts.length, 0);
  (await assert.rejects(async () => (await f.service.extend("other", f.logical.logicalSessionId, { requestId: "extend:1" })), { code: "VERIFICATION_NOT_FOUND" }));
  assert.equal((await f.service.extend(f.task.id, f.logical.logicalSessionId, { requestId: "extend:1" })).limit, 2);
  assert.equal((await f.service.extend(f.task.id, f.logical.logicalSessionId, { requestId: "extend:1" })).limit, 2);
  (await assert.rejects(async () => (await f.service.extend(f.task.id, f.logical.logicalSessionId, { requestId: "extend:1", amount: 2 })), { code: "VERIFICATION_REQUEST_CONFLICT" }));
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
  assert.equal((await f.service.read(f.logical.logicalSessionId)).used, 1);
});

test("invalid scope, incomplete development, and invalid commands spend nothing", async t => {
  const f = await fixture(t);
  await assert.rejects((f.service.execute({ ...f.metadata, binding: null }, f.input("r"))));
  await assert.rejects((f.service.execute(f.metadata, { ...f.input("r"), developmentComplete: false })), { code: "DEVELOPMENT_NOT_FINISHED" });
  await assert.rejects((f.service.execute(f.metadata, { ...f.input("r"), commands: [] })), { code: "VERIFICATION_COMMANDS_INVALID" });
  assert.equal((await f.service.list(f.task.id)).length, 0);
});

test("a bound session runs a real command after its delivery operation completed", async t => {
  const f = await fixture(t, { run: promisify(execFile) });
  f.store.db.run("UPDATE agent_operations SET status='completed' WHERE operation_id='instruction:1'");
  const store = Object.create(f.store, { getRunningAgentTaskForSession: {
    value: () => assert.fail("unexpected operation lookup")
  } });
  const authority = new ChecklistDatabaseService({ store });
  const checklist = new ChecklistDatabaseService({ store: f.store });
  assert.equal(checklist.scope(f.metadata).task.id, f.task.id);
  assert.equal(authority.authorizedSession(f.metadata).logical.logicalSessionId, f.logical.logicalSessionId);
  const result = (await f.service.inspect(f.metadata));
  assert.equal(result.instructionId, f.logical.logicalSessionId);
  assert.equal(result.budget, null);
  assert.equal(result.admission.canStart, true);
  assert.match((await f.service.contextForSession(f.sessionId)).prompt, /"used":0/);
  const run = await callVerificationBudgetTool(f.service, { context: f.metadata,
    arguments: { ...f.input("completed-delivery"), action: "run",
      commands: [{ file: process.execPath, args: ["-p", "'started'"] }] } });
  assert.equal(run.results[0].stdout.trim(), "started");
  assert.equal(run.budget.used, 1);
  await assert.rejects(f.service.inspect({ ...f.metadata, binding: null }));
});

test("verification cannot charge a new operation that arrived during workspace lookup", async t => {
  const f = await fixture(t);
  f.service.workingDirectory = async () => {
    f.store.updateAgentTask("instruction:1", { status: "completed" });
    f.store.enqueueAgentTask({ operationId: "replacement", sessionId: f.sessionId, agentId: f.agent.agentId,
      kind: "user", priority: 0, text: "new message", source: { type: "desktop" } });
    f.store.claimAgentTask("replacement");
    return "/tmp";
  };
  const result = await f.service.execute(f.metadata, f.input("new:run"));
  assert.equal(result.budget.used, 1);
  assert.equal(f.calls.length, 1);
  assert.equal(f.store.selectOne("SELECT operation_id FROM verification_budget_charges").operation_id, null);
});

test("known spawn failure refunds while interrupted execution remains charged", async t => {
  const f = await fixture(t, { run: async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); } });
  const result = await f.service.execute(f.metadata, f.input("run:1"));
  assert.equal(result.budget.used, 0);
  const scope = (await f.service.current(f.metadata));
  (await f.service.reserve(scope, "uncertain")); (await f.service.recover());
  assert.equal((await f.service.read(scope.instructionId)).used, 1);
  assert.equal((await f.service.inspect(f.metadata,{executionId:"uncertain"})).executionReceipt.matches[0].status,"interrupted");
  assert.equal((await f.service.reserve(scope, "uncertain")).launch, false);
});

test("SQLite reopen preserves charges and existing limits despite changed defaults", async t => {
  const dir = await mkdtemp(join(tmpdir(), "corptie-budget-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "budget.sqlite"), f = await fixture(t, { dbPath: path });
  await f.service.execute(f.metadata, f.input("run:1")); (await f.service.setDefault(7));
  const reopened = new CorptieStore({ dbPath: path, configPath: "/unused-budget-reopened", manageProcessEnvironment: false });
  await reopened.initialize({ resolveDataPath: false }); t.after(() => reopened.close());
  const service = new VerificationBudgetService({ store: projectWorkspaceTestStore(reopened) });
  assert.equal((await service.read(f.logical.logicalSessionId)).used, 1); assert.equal((await service.read(f.logical.logicalSessionId)).limit, 3);
  assert.equal((await service.defaultLimit()), 7);
});

test("all Providers share the same verification entry contract", async t => {
  for (const provider of ["codex-app-server", "claude-sdk", "openclacky", "antigravity"]) {
    const f = await fixture(t, { provider });
    const result = await callVerificationBudgetTool(f.service, { context: f.metadata, arguments: { action: "run", ...f.input("r") } });
    assert.equal(result.budget.used, 1); assert.match(result.budget.limitation, /绕过/);
  }
  const validate = new Ajv({ strict: false }).compile(verificationBudgetDynamicTools[0].inputSchema);
  assert.equal(validate({ action: "get" }), true); assert.equal(validate({ action: "run" }), false);
  const batch = { action:"run",executionId:"batch",developmentComplete:true,commands:[{file:"check",args:[]}] };
  assert.equal(validate(batch), true);
  assert.equal(validate({...batch,planId:"plan"}), false);
  assert.equal(validate({...batch,planId:""}), false);
  assert.equal(validate({action:"get",planId:"plan"}), false);
  assert.equal(validate({ action: "extend", amount: 100 }), false);
});

test("desktop mutations require user transport and preview stays read-only", async t => {
  const f = await fixture(t); await f.service.execute(f.metadata, f.input("run:1"));
  const response = (headers, preview) => new Promise(resolve => {
    handleVerificationBudgetHttp({ request: { method: "POST", headers, socket: { remoteAddress: "127.0.0.1" } }, response: {},
      url: new URL(`http://localhost/worker-sessions/${encodeURIComponent(f.task.id)}/verification-budgets/${encodeURIComponent(f.logical.logicalSessionId)}/extend`), service: f.service,
      readJson: async () => ({ requestId: "local-extend" }), sendJson: (_response, status, value) => resolve({ status, value }), preview });
  });
  assert.equal((await response({ "x-corptie-agent-id": "agent" }, false)).status, 403);
  assert.equal((await response({}, true)).status, 403);
  assert.equal((await response({}, false)).status, 200);
});



test("an interrupted verification aborts only its own executor", async t => {
  let started; const start = new Promise(resolve => { started = resolve; });
  const f = await fixture(t, { run: async (_file, _args, { signal }) => {
    started(); return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { code: "ABORT_ERR" }))));
  } });
  const request = f.input("r");
  request.commands.push({ file: "must-not-run", args: [] });
  const execution = f.service.execute(f.metadata, request); await start;
  assert.equal((await f.service.execute(f.metadata, request)).launch, false);
  (await f.service.cancelSession("other")); assert.equal(f.service.active.size, 1);
  (await f.service.cancelSession(f.sessionId));
  const result = await execution; assert.equal(result.results.length, 1); assert.equal(result.budget.runs[0].status, "cancelled"); assert.equal(result.results[0].reason, "ABORT_ERR"); assert.equal(result.budget.used, 1);
});



test("a stop during admission settles without starting a command or consuming quota", async t => {
  const f = await fixture(t);
  f.service.workingDirectory = () => {
    f.service.cancelSession(f.sessionId);
    return "/tmp";
  };
  const result = await f.service.execute(f.metadata, f.input("stop-before-launch"));
  assert.equal(f.calls.length, 0);
  assert.equal(result.budget.runs[0].status, "not_started");
  assert.equal(result.budget.used, 0);
});

test("missing workspace for a new batch leaves no budget or receipt", async t => {
  const f = await fixture(t);
  f.service.workingDirectory = () => { throw new Error("missing workspace"); };
  await assert.rejects(f.service.execute(f.metadata, f.input("missing-cwd")), /missing workspace/);
  assert.equal((await f.service.inspect(f.metadata)).budget, null);
  assert.equal(f.calls.length, 0);
});

test("paired budget API authenticates, scopes the worker Session, and deduplicates user extensions", async t => {
  const f = await fixture(t); await f.service.execute(f.metadata, f.input("r"));
  const dir = await mkdtemp(join(tmpdir(), "budget-device-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const authority = new ClientDeviceAuthority(dir); await authority.initialize();
  const invite = authority.invite(), claim = authority.claim({ ...invite, name: "BudgetPhone" });
  authority.approve(invite.pairingId, true); const credentials = await authority.exchange(claim);
  const gateway = new ClientDeviceGateway(authority, { verificationBudgetService: f.service });
  const server = createServer((req, res) => gateway.handle(req, res));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const url = `http://127.0.0.1:${server.address().port}/client/v1/worker-sessions/${encodeURIComponent(f.task.id)}/verification-budgets`;
  assert.equal((await fetch(url)).status, 401);
  const headers = { authorization: `Bearer ${credentials.accessToken}`, "content-type": "application/json" };
  assert.equal((await (await fetch(url, { headers })).json()).budgets.length, 1);
  const extension = `${url}/${encodeURIComponent(f.logical.logicalSessionId)}/extend`, init = { method: "POST", headers, body: JSON.stringify({ requestId: "same-request", amount: 1 }) };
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
  const budget=(await f.service.read(f.logical.logicalSessionId));
  assert.equal(budget.enabled,false);assert.equal(budget.used,5);assert.equal(budget.remaining,null);
  assert.equal(budget.status,'disabled');assert.deepEqual((await f.service.pendingNotices()),[]);
  assert.equal(f.interrupts.length,0);
});

test("editing the session policy updates the existing balance", async t => {
  const f = await fixture(t);
  await f.service.execute(f.metadata, f.input("first"));
  await f.service.updatePolicy(f.logical.logicalSessionId, { enabled: true, limit: 2 });
  const state = await f.service.inspect(f.metadata);
  assert.equal(state.currentState.enabled, true);
  assert.equal(state.currentState.remaining, 1);
});

test("pause produces one typed card and stable native notice; list state clears after extension",async t=>{
  const f=await fixture(t,{run:async()=>{throw Object.assign(new Error('failed'),{code:1,stdout:'original output'});}});
  (await f.service.setDefault(1));const before=f.store.stateRevision();
  const result=await f.service.execute(f.metadata,f.input('failure'));
  assert.equal(result.results[0].stdout,'original output');assert.equal(result.budget.pauseReason,'budget');
  assert.ok(f.store.stateRevision()>before);
  const item=f.store.selectOne("SELECT * FROM session_items WHERE id LIKE 'verification-budget:%'");
  assert.equal(JSON.parse(item.raw_metadata_json).coordinationEvent.kind,'verification_budget');
  const notice=(await f.service.pendingNotices())[0];assert.equal(notice.instructionId,f.logical.logicalSessionId);
  assert.equal((await f.service.pendingNotices())[0].id,notice.id);
  assert.ok((await f.service.pausedForSession(f.logical.logicalSessionId)));
  (await f.service.extend(f.task.id,f.logical.logicalSessionId,{requestId:'only-add',amount:1}));
  assert.ok((await f.service.pausedForSession(f.logical.logicalSessionId)));
  assert.equal((await f.service.read(f.logical.logicalSessionId)).resumeRequested,false);
  (await f.service.extend(f.task.id,f.logical.logicalSessionId,{requestId:'add-continue',amount:1,resume:true}));
  assert.equal((await f.service.pausedForSession(f.logical.logicalSessionId)),null);
  assert.deepEqual((await f.service.pendingNotices()),[]);assert.equal((await f.service.read(f.logical.logicalSessionId)).resumeRequested,true);
});

test("disabling a paused cap and enabling it again records a fresh pause", async t => {
  const f = await fixture(t, { run: async () => { throw new Error("failed"); } });
  await f.service.setDefault(1);
  const first = await f.service.execute(f.metadata, f.input("first"));
  assert.equal(first.budget.pauseGeneration, 1);
  await f.service.updatePolicy(f.task.id, { enabled:false, limit:1 });
  assert.equal((await f.service.inspect(f.metadata)).admission.canStart, true);
  await f.service.updatePolicy(f.task.id, { enabled:true, limit:2 });
  const second = await f.service.execute(f.metadata, f.input("second"));
  assert.equal(second.budget.used, 2);
  assert.equal(second.budget.pauseReason, "budget");
  assert.equal(second.budget.pauseGeneration, 2);
  assert.equal(second.budget.resumeRequested, false);
  assert.equal(f.store.selectAll("SELECT id FROM session_items WHERE id LIKE 'verification-budget:%'").length, 2);
});

test("add and continue waits for original terminal state, queues once, and survives retry",async t=>{
  const f=await fixture(t,{run:async()=>{throw Object.assign(new Error('failed'),{code:1});}});
  (await f.service.setDefault(1));await f.service.execute(f.metadata,f.input('failed'));
  const resumed=()=>f.store.listAgentTasksForSession(f.sessionId).filter(operation=>operation.source?.verificationContinuation?.instructionId===f.logical.logicalSessionId);
  const input={action:'extend',instructionId:f.logical.logicalSessionId,amount:3,resume:true};
  await f.service.control(f.logical.logicalSessionId,input,{requestId:'same'});
  assert.equal(resumed().length,0);assert.equal((await f.service.read(f.logical.logicalSessionId)).resumeRequested,true);
  f.store.updateAgentTask('instruction:1',{status:'completed'});
  await f.service.resumeBudget(f.logical.logicalSessionId);
  await f.service.control(f.logical.logicalSessionId,input,{requestId:'same'});
  assert.equal(resumed().length,1);assert.equal((await f.service.read(f.logical.logicalSessionId)).limit,4);
  assert.equal((await f.service.operationRoot(f.store.selectOne('SELECT * FROM agent_operations WHERE operation_id=?',[resumed()[0].operationId]))).instructionId,f.logical.logicalSessionId);
});

test("continuation admission rolls back its identity when mailbox acceptance fails",async t=>{
  const f=await fixture(t,{run:async()=>{throw Object.assign(new Error('failed'),{code:1});}});
  (await f.service.setDefault(1));await f.service.execute(f.metadata,f.input('failed'));
  f.store.updateAgentTask('instruction:1',{status:'completed'});
  f.store.db.run("CREATE TRIGGER reject_test_budget_mailbox BEFORE INSERT ON session_mailbox_messages BEGIN SELECT RAISE(ABORT,'queue unavailable'); END;");
  await assert.rejects((f.service.control(f.logical.logicalSessionId,{action:'extend',instructionId:f.logical.logicalSessionId,amount:1,resume:true},{requestId:'retry'})));
  let budget=(await f.service.read(f.logical.logicalSessionId));assert.equal(budget.limit,1);assert.equal(budget.resumeRequested,false);assert.deepEqual(budget.resumeOperationIds,[]);
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).filter(operation=>operation.operationId.startsWith('verification-resume:')).length,0);
  f.store.db.run('DROP TRIGGER reject_test_budget_mailbox');
  await f.service.control(f.logical.logicalSessionId,{action:'extend',instructionId:f.logical.logicalSessionId,amount:1,resume:true},{requestId:'retry'});
  assert.equal((await f.service.read(f.logical.logicalSessionId)).resumeOperationIds.length,1);
});

test("adding budget never resumes explicit stop, unknown outcome, or user cancellation",async t=>{
  for(const mode of ['user','unknown','cancelled']){
    const f=await fixture(t,{run:async()=>{throw Object.assign(new Error('failed'),{code:1});}});
    (await f.service.setDefault(1));await f.service.execute(f.metadata,f.input('failed'));
    if(mode==='user')(await f.service.stop(f.task.id,f.logical.logicalSessionId));
    if(mode==='unknown')f.store.db.run("UPDATE verification_budgets SET pause_reason='recovery_unknown' WHERE instruction_id=?",[f.logical.logicalSessionId]);
    f.store.updateAgentTask('instruction:1',{status:'cancelled',cancellation:{actor:'user',reason:'USER_STOP'}});
    const launches=()=>f.store.listAgentTasksForSession(f.sessionId).filter(operation=>operation.operationId.startsWith('verification-resume:')).length;
    await f.service.control(f.logical.logicalSessionId,{action:'extend',instructionId:f.logical.logicalSessionId,amount:1,resume:true},{requestId:'more'});
    assert.equal(launches(),0);
    if(mode!=='cancelled')assert.equal((await f.service.read(f.logical.logicalSessionId)).pauseReason,mode==='user'?'user':'recovery_unknown');
  }
});

test("verification history is cursor-paged, scope checked, and contains no output copies",async t=>{
  const f=await fixture(t);for(let n=0;n<25;n++)await f.service.execute(f.metadata,f.input(`run:${n}`));
  const budget=(await f.service.read(f.logical.logicalSessionId));assert.equal(budget.runs.length,20);assert.equal(budget.runsHasMore,true);
  const page=(await f.service.records(f.task.id,f.logical.logicalSessionId,budget.nextRunCursor));
  assert.equal(page.runs.length,5);assert.equal(page.hasMore,false);
  assert.equal(page.runs[0].executionId,'run:4');assert.equal(page.runs[4].executionId,'run:0');
  assert.equal(page.runs[0].stdout,undefined);
  (await assert.rejects(async ()=>(await f.service.records('foreign',f.logical.logicalSessionId)),{code:'VERIFICATION_NOT_FOUND'}));
  (await assert.rejects(async ()=>(await f.service.records(f.task.id,f.logical.logicalSessionId,'-1')),{code:'VERIFICATION_CURSOR_INVALID'}));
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


test("all messages in the same session use one balance and keep execution receipts", async t => {
  const f = await fixture(t);
  await f.service.setDefault(3);
  await f.service.execute(f.metadata, f.input("original:run"));
  for (const [id, text] of [["plain", "查看进度"], ["continue", "继续"]]) {
    const running = f.store.getRunningAgentTaskForSession(f.sessionId);
    f.store.updateAgentTask(running.operationId, { status: "completed" });
    f.store.enqueueAgentTask({ operationId: id, sessionId: f.sessionId, agentId: f.agent.agentId,
      kind: "user", priority: 0, text, source: { type: "desktop" } });
    f.store.claimAgentTask(id);
    const result = await f.service.inspect(f.metadata, { executionId: "original:run" });
    assert.equal(result.instructionId, f.logical.logicalSessionId);
    assert.equal(result.currentState.remaining, 2);
    assert.equal(result.executionReceipt.status, "found");
    assert.equal((await f.service.execute(f.metadata, f.input("original:run"))).launch, false);
  }
  assert.equal(f.calls.length, 1);
});



test("fresh host budget context is reusable until changed, sees increments, and never initializes another ledger",async t=>{
  const f=await fixture(t);(await f.service.setDefault(1));await f.service.execute(f.metadata,f.input('r'));
  const before=(await f.service.contextForSession(f.logical.logicalSessionId));
  assert.equal(before.contextReusable,true);assert.match(before.prompt,/"remaining":0/);
  (await f.service.extend(f.task.id,f.logical.logicalSessionId,{requestId:'more',amount:3}));
  const after=(await f.service.contextForSession(f.logical.logicalSessionId));
  assert.match(after.prompt,/"remaining":3/);assert.notEqual(before.prompt,after.prompt);
  assert.equal((await f.service.read(f.logical.logicalSessionId)).used,1);
  assert.equal(f.store.selectOne('SELECT COUNT(*) n FROM verification_budgets').n,1);
});


test("a paused session verification does not block message admission", async t => {
  const f = await fixture(t);
  await f.service.setDefault(1);
  await f.service.execute(f.metadata, f.input("last-pass"));
  await assert.rejects(f.service.execute(f.metadata, f.input("over-budget")), { code: "VERIFICATION_BUDGET_EXHAUSTED" });
  f.store.updateAgentTask("instruction:1", { status: "completed" });
  const { SessionMailboxService } = await import("../src/application/sessionMailboxService.mjs");
  const mailbox = new SessionMailboxService({ store: f.store });
  for (const [operationId, text] of [["new:queued", "Implement an unrelated feature"], ["continue:queued", "继续"]]) {
    f.store.enqueueAgentTask({ operationId, sessionId: f.sessionId, agentId: f.agent.agentId,
      kind: "user", priority: 0, text, source: { type: "desktop" } });
    assert.equal(mailbox.dispatchDecision(f.store.getAgentTask(operationId)).allowed, true);
    const state = await f.service.stateForOperation(operationId);
    assert.equal(state.instructionId, f.logical.logicalSessionId);
    assert.equal(state.admission.canStart, false);
  }
});



test("a child session has its own policy, balance and receipts", async t => {
  const f = await fixture(t);
  await f.service.execute(f.metadata, f.input("shared-id"));
  const child = f.store.createWorkerSession({ projectId: f.project.id, title: "Child", mainAgentId: f.agent.agentId, parentWorkerSessionId: f.task.id });
  const childId = child.id;
  f.store.createSession({ id: childId, agentId: f.agent.agentId, provider: "codex-app-server",
    projectId: f.project.id, workerSessionId: child.id, sessionKind: "worker" });
  f.store.createLogicalSessionRoute({ logicalSessionId: childId, legacySessionId: childId,
    providerId: "codex-app-server", providerThreadId: "child-budget", providerSessionId: "provider:child-budget", boundCwd: "/tmp", sessionName: "Child" });
  const childContext = sessionToolTestContext(f.store, { sessionId: childId, providerBindingId: f.store.getLogicalSession(childId).activeBinding.bindingId });
  const childReceipt = await f.service.inspect(childContext, { executionId: "shared-id" });
  assert.equal(childReceipt.executionReceipt.status, "not_found");
  assert.equal(childReceipt.budget, null);
  const before = await f.service.snapshot(childId);
  assert.equal(before.policyEditable, true);
  assert.deepEqual(before.budgets, []);
  await f.service.updatePolicy(childId, { enabled: true, limit: 2 });
  await f.service.reserve({ instructionId: childId, workerSessionId: child.id, sessionId: childId }, "shared-id");
  await assert.rejects(f.service.reserve({instructionId:childId,workerSessionId:f.task.id,sessionId:childId},"shared-id"),
    {code:"VERIFICATION_EXECUTION_CHANGED"});
  await assert.rejects(f.service.reserve({instructionId:"instruction:1",workerSessionId:f.task.id,sessionId:f.task.id},"fresh-id"),
    {code:"VERIFICATION_EXECUTION_CHANGED"});
  assert.equal((await f.service.snapshot(childId)).budgets[0].remaining, 1);
  assert.equal((await f.service.snapshot(f.logical.logicalSessionId)).budgets[0].remaining, null);
  const parent = await f.service.inspect(f.metadata, { executionId: "shared-id" });
  assert.equal(parent.executionReceipt.matches[0].status, "passed");
});


test("migration carries message ledgers into the session and retains uncertain receipts", async t => {
  const dir = await mkdtemp(join(tmpdir(), "corptie-budget-upgrade-"));
  const path = join(dir, "budget.sqlite");
  const f = await fixture(t, { dbPath: path });
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const i of [1, 2]) {
    f.store.db.run(`INSERT INTO verification_budgets(instruction_id,worker_session_id,session_id,limit_count,created_at,enabled,pause_reason)
      VALUES(?,?,?,3,?,1,'recovery_unknown')`, [`old:${i}`, f.task.id, f.logical.logicalSessionId, `2026-01-0${i}`]);
    f.store.db.run(`INSERT INTO verification_budget_charges(instruction_id,execution_id,status,created_at)
      VALUES(?,?,'unknown',?)`, [`old:${i}`, `run:${i}`, `2026-01-0${i}`]);
  }
  prepareLegacySchemaFixture(f.store.db);
  f.store.db.run("PRAGMA user_version=11");
  await f.store.close();
  const reopened = new CorptieStore({ dbPath: path, configPath: join(dir, "config.json"), manageProcessEnvironment: false });
  await reopened.initialize({ resolveDataPath: false, initializeRuntimeIndexes: false });
  t.after(() => reopened.close());
  const service = new VerificationBudgetService({ store: projectWorkspaceTestStore(reopened) });
  const [budget] = (await service.snapshot(f.logical.logicalSessionId)).budgets;
  assert.equal(budget.used, 2);
  assert.equal(budget.remaining, 1);
  assert.equal(budget.admission.canStart, true);
  assert.deepEqual(new Set(budget.runs.map(run => run.executionId)), new Set(["run:1", "run:2"]));
  assert.equal((await service.reserve({ instructionId: budget.instructionId, workerSessionId: f.task.id, sessionId: budget.sessionId }, "run:1")).launch, false);
});

test("default budget preserves a disabled policy and rejects stale concurrent edits", async t => {
  const f = await fixture(t);
  const before = await f.service.defaults();
  await f.service.setDefault(6, { enabled: false, before });
  assert.deepEqual(await f.service.defaults(), { limit: 6, enabled: false });
  await assert.rejects(f.service.setDefault(5, { enabled: true, before }), { code: "SETTINGS_CHANGED" });
  assert.deepEqual(await f.service.defaults(), { limit: 6, enabled: false });
});
