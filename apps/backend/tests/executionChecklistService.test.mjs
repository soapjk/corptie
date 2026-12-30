import { sessionToolTestContext } from "./helpers/sessionToolTestAuthority.mjs";
import { migrateWorkerFixture } from "./helpers/sessionIdentityFixture.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { SessionMailboxService } from "../src/application/sessionMailboxService.mjs";
import { retireChecklistPhases } from "../src/store/migrations/executionChecklistMigrations.mjs";
import { ExecutionChecklistService } from "../src/application/executionChecklistService.mjs";
import { executionChecklistDynamicTools } from "../src/application/executionChecklistDynamicTools.mjs";
import { executeChecklistTool } from "../src/store/coordinationChecklistTool.mjs";
import Ajv from "ajv";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { handleExecutionChecklistHttp } from "../src/application/executionChecklistHttpApi.mjs";

async function fixture(t, providerId = "codex-app-server", dbPath = ":memory:", migrated = false) {
  const store = new CorptieStore({ dbPath, configPath: "/unused-checklist-config", manageProcessEnvironment: false });
  t.after(() => store.close());
  await store.initialize({ resolveDataPath: false, performMigrations: !migrated, initializeRuntimeIndexes: !migrated });
  let task, sessionId;
  if (migrated) {
    sessionId = "public:checklist";
    ({ task } = migrateWorkerFixture(store, { sessionId, provider: providerId, turnId: "initial" }));
  } else {
    const role = store.createAgent({ name: "Worker" });
    const project = store.createProject({ name: "Checklists" });
    task = store.createWorkerSession({ projectId: project.id, title: "Finite_project", mainAgentId: role.agentId });
    sessionId = task.id;
    store.createSession({ id: sessionId, agentId: role.agentId, title: "Checklist", provider: providerId, projectId: project.id, workerSessionId: task.id, raw: { activeTurnId: "initial" }, sessionKind: "worker" });
  }
  store.createLogicalSessionRoute({ logicalSessionId: task.id, legacySessionId: sessionId,
    providerThreadId: "checklist", providerSessionId: "provider:checklist", providerId, boundCwd: "/tmp", sessionName: "Checklist" });
  const logical = store.getLogicalSessionByLegacySessionId(sessionId);
  let date = "2026-11-03T00:00:00.000Z", supported = true;
  const wakes = [], changes = [];
  const mailbox = new SessionMailboxService({ store });
  const service = new ExecutionChecklistService({ store, mailbox, clock: () => date, canExecute: () => supported,
    wake: (...args) => wakes.push(args), changed: value => changes.push(structuredClone(value)) });
  const context = { logicalSessionId: logical.logicalSessionId, turnId: "initial", bindingId: logical.activeBinding.bindingId, model: true };
  let serial = 0;
  const update = (input, ctx = context) => {
    const plan = service.read(task.id, { planId: input.planId });
    return service.mutate(task.id, { operationId: `op:${++serial}`, expectedRevision: plan?.revision ?? 0,
      ...(input.action !== "create" && { planId: plan.planId }), ...input }, ctx);
  };
  const create = () => update({ action: "create", steps: [{ text: "Inspect" }, { text: "Implement" }, { text: "Validate" }] });
  return { store, service, task, logical, context, mailbox, wakes, changes, update, create,
    setDate: value => { date = value; }, unsupported: () => { supported = false; } };
}

test("checking off delegated work does not claim a delivery or invalidate an unrelated review",async t=>{
  const f = await fixture(t);
  const plan = f.create().checklist;
  const [work, review] = plan.steps;
  work.assignment = {workerSessionId:"session:child",dispatchId:"dispatch:work"};
  f.service.save(plan);
  const done = f.update({action:"status",itemId:work.stepId,status:"completed"}).checklist;
  assert.equal(done.steps[0].completionEvidence,undefined);
  f.update({action:"status",itemId:review.stepId,status:"completed",reason:"已目检"});
  const reopened = f.update({action:"status",itemId:work.stepId,status:"pending"}).checklist;
  assert.equal(reopened.steps[1].status,"completed");
  assert.equal(reopened.steps[1].reason,"已目检");
});

test("old phases are rejected at both checklist write boundaries",async t=>{
  const f = await fixture(t);
  assert.throws(()=>f.update({action:"create",steps:[{text:"Inspect",phase:"verification"}]}),
    {code:"CHECKLIST_UNKNOWN_FIELD"});
  const plan = f.create().checklist;
  assert.throws(()=>f.update({action:"edit",itemId:plan.steps[0].stepId,phase:"delivery"}),
    {code:"CHECKLIST_UNKNOWN_FIELD"});
  assert.equal(f.service.read(f.task.id).revision,plan.revision);
});

test("the one-time migration preserves progress, explicit dependencies, evidence and user pauses", async t => {
  const f = await fixture(t);
  const {checklist:plan} = f.create();
  const [first, second, last] = plan.steps;
  Object.assign(first, {phase:"implementation",status:"completed",reason:"已交付",
    assignment:{workerSessionId:"session:child"},completionEvidence:{deliveryOperationId:"delivery"}});
  second.phase = "implementation";
  Object.assign(last,{phase:"verification",dependsOnStepIds:[second.stepId]});
  f.service.save(plan);
  const repo = f.service.repository;
  repo.saveRuntime(plan.planId,{...repo.runtime(plan.planId),state:"paused_user",pauseReason:"user",
    verification:{executionId:"previous"}});
  retireChecklistPhases(f.store);
  const saved = f.service.read(f.task.id,{planId:plan.planId});
  assert.equal(saved.revision,plan.revision);
  assert.equal(saved.completedCount,1);
  assert.deepEqual(saved.steps.map(s=>s.stepId),plan.steps.map(s=>s.stepId));
  assert.ok(saved.steps.every(s=>!Object.hasOwn(s,"phase")));
  assert.equal(saved.steps[0].reason,first.reason);
  assert.deepEqual(saved.steps[0].completionEvidence,first.completionEvidence);
  assert.deepEqual(saved.steps[2].dependsOnStepIds,[second.stepId,first.stepId]);
  assert.equal(repo.runtime(plan.planId).pauseReason,"user");
  assert.equal(repo.runtime(plan.planId).verification,undefined);
  retireChecklistPhases(f.store);
  assert.deepEqual(f.service.read(f.task.id,{planId:plan.planId}),saved);
});

test("CRUD, undo, stable IDs, stale revisions and idempotency never overwrite competing changes", async t => {
  const f = await fixture(t); f.create(); const itemId = f.service.read(f.task.id).steps[0].stepId;
  const command = { action: "status", status: "completed", itemId, expectedRevision: 1, operationId: "repeat" };
  f.update(command); const receipt = f.update(command).receipt;
  assert.equal(receipt.revision, 2); assert.equal(f.service.read(f.task.id).revision, 2);
  assert.throws(() => f.update({ ...command, status: "pending" }), /CHECKLIST_OPERATION_CONFLICT/);
  assert.throws(() => f.update({ action: "edit", itemId, text: "stale", expectedRevision: 1 }), /STALE/);
  f.update({ action: "status", itemId, status: "pending" });
  f.update({ action: "edit", itemId, text: "Updated", condition: "observable evidence" });
  assert.equal(f.service.read(f.task.id).steps[0].stepId, itemId);
  f.update({ action: "move", itemId, position: 2 });
  f.update({ action: "remove", itemId }); f.update({ action: "add", text: "Final verification" });
  assert.equal(f.service.read(f.task.id).steps.length, 3);
  assert.equal(f.service.read(f.task.id).steps[2].text, "Final verification");
});

test("Session scope and model tool schema cannot target another worker Session or create without current scope", async t => {
  const f = await fixture(t);
  const metadata = sessionToolTestContext(f.store, { sessionId: f.logical.logicalSessionId, providerBindingId: f.context.bindingId });
  assert.equal(f.service.scope(metadata).task.id, f.task.id);
  assert.throws(() => f.service.scope({ ...metadata, binding: null }), /SCOPE/);
  assert.throws(() => f.service.scope({ ...metadata, metadata: { ...metadata.metadata, workerSessionId: "other" } }), /SCOPE/);
  const validate = new Ajv({ strict: false }).compile(executionChecklistDynamicTools[0].inputSchema);
  assert.equal(validate({ action: "get" }), true);
  assert.equal(validate({ action: "status", itemId: "item" }), false);
  assert.equal(validate({ action: "get", workerSessionId: "other" }), false);
  const steps = [{text:"Inspect"}], itemId = "item", itemIds = [itemId];
  const valid = [
    {action:"status",itemId,status:"completed",requiresUser:false}, {action:"add",steps},
    {action:"remove",itemId}, {action:"edit",itemId,text:"New"}, {action:"move",itemId,position:0},
    {action:"assign",itemIds,workerSessionId:"session:child"}, {action:"assign",itemIds,dispatchId:"dispatch:one"},
    {action:"unassign",itemIds}, {action:"close"}, {action:"replace",steps}
  ];
  for (const change of valid) {
    assert.equal(validate(change), false, change.action);
    assert.equal(validate({ ...change, planId:"plan", limit:1 }), true, change.action);
  }
  for (const args of [
    {action:"get",operationId:"read"}, {action:"create",steps,expectedRevision:0},
    {action:"create",steps,planId:"plan"}, {action:"add",planId:"plan",text:"wrong"},
    {action:"edit",planId:"plan",itemId}, {action:"assign",itemIds,planId:"plan"},
    {action:"status",planId:"plan",itemId,status:"completed",requiresUser:true},
    {action:"status",planId:"plan",itemId,status:"blocked"},
    {action:"status",planId:"plan",itemId,status:"blocked",reason:""},
    {action:"status",planId:"plan",itemId,status:"completed",offset:1},
    {action:"create",steps,limit:100}, {action:"get",limit:0}, {action:"create",steps,executionEnabled:false}
  ]) assert.equal(validate(args), false, JSON.stringify(args));
  assert.deepEqual(executeChecklistTool(f.service, { context: metadata, arguments: { action: "get" } }).checklist,
    {lifecycle:"not_created",steps:[]});
  assert.equal(f.changes.length, 0);
});

test("the current Session selects a plan across instructions and isolates other Sessions", async t => {
  const f = await fixture(t, "codex-app-server", ":memory:", true);
  const { logicalSessionId, legacySessionId } = f.logical;
  assert.equal(logicalSessionId, f.task.id);
  assert.notEqual(logicalSessionId, legacySessionId);
  const context = sessionToolTestContext(f.store, { sessionId: logicalSessionId, providerBindingId: f.context.bindingId });
  f.store.enqueueAgentTask({operationId:"original", sessionId:legacySessionId, agentId:f.task.role_id,
    kind:"user",priority:10,text:"First",source:{type:"desktop"}});
  f.store.claimAgentTask("original");
  const first = executeChecklistTool(f.service, { context, invocationId:"first-plan", arguments: {action:"create", steps:[{text:"First"}]} }).checklist;
  const second = f.update({action:"create", steps:[{text:"Second"}]},
    {...f.context, instructionId:"independent", sourceOperationId:null, turnId:"other"}).checklist;
  assert.equal(f.service.read(logicalSessionId).planId, second.planId);
  const selected = executeChecklistTool(f.service, {context, arguments:{action:"get"}}).checklist;
  assert.equal(selected.workerSessionId, logicalSessionId);
  assert.equal(selected.planId, second.planId);
  assert.equal(f.service.read(logicalSessionId, {instructionId:"original"}).planId, first.planId);
  assert.equal(f.service.read(logicalSessionId, {instructionId:"independent",planId:first.planId}).planId, first.planId);
  const change = {action:"status",itemId:first.steps[0].itemId, status:"inProgress"};
  assert.throws(() => executeChecklistTool(f.service,{context,arguments:change}), {code:"CHECKLIST_PLAN_ID_REQUIRED"});
  f.store.updateAgentTask("original", {status:"completed"});
  f.store.enqueueAgentTask({operationId:"answer",sessionId:legacySessionId,agentId:f.task.role_id,kind:"user",
    priority:10,text:"Answer",source:{type:"remote-client",userInputTurnId:"initial",userInputItemId:"question"}});
  f.store.claimAgentTask("answer");
  f.service.instructionRoot = () => assert.fail("ordinary checklist reads and edits must not walk the instruction chain");
  const call = (args, invocationId) => executeChecklistTool(f.service, {context,arguments:args,invocationId}).checklist;
  assert.equal(call({action:"get",planId:first.planId}).steps[0].status,"pending");
  const changed = call({...change,planId:first.planId},"advance-first");
  assert.equal(changed.planId,first.planId);
  f.store.updateAgentTask("answer", {status:"completed"});
  f.store.enqueueAgentTask({operationId:"continue",sessionId:legacySessionId,agentId:f.task.role_id,kind:"user",
    priority:10,text:"Continue",source:{type:"mailbox_event",checklistContinuation:{planId:first.planId}}});
  f.store.claimAgentTask("continue");
  assert.equal(call({action:"get"}).planId,first.planId);
  assert.equal(call({action:"get",planId:second.planId}).planId,second.planId);
  assert.equal(call({...change,planId:first.planId},"advance-first").steps[0].status,"inProgress");
  assert.throws(() => call({...change,planId:second.planId},"advance-first"),{code:"CHECKLIST_OPERATION_CONFLICT"});
  assert.throws(() => call({...change,planId:second.planId}),{code:"CHECKLIST_ITEM_NOT_FOUND"});
  assert.throws(() => call({...change,planId:first.planId,expectedRevision:1}),{code:"TOOL_ARGUMENT_SCHEMA_INVALID"});
  assert.equal(f.service.read(logicalSessionId).planId,second.planId);
  assert.equal(f.service.read(logicalSessionId).closed,false);
  assert.equal(f.service.read(legacySessionId, {planId:first.planId}), null);
  const child = f.store.createWorkerSession({projectId:f.task.project_id,parentWorkerSessionId:logicalSessionId,
    mainAgentId:f.task.role_id,title:"Child"});
  assert.equal(f.service.read(child.id, {planId:first.planId}), null);
  assert.throws(() => f.service.mutate(child.id, {...change,planId:first.planId,operationId:"cross",expectedRevision:0}),{code:"CHECKLIST_NOT_FOUND"});
  assert.equal(f.service.repository.runtime(first.planId).budgetSessionId,logicalSessionId);
  assert.equal(f.service.repository.runtime(first.planId).sourceOperationId,"original");
});

test("follow-ups can edit the same plan without replacing it or changing its origin", async t => {
  const f = await fixture(t);
  const first = f.create().checklist;
  const second = f.create().checklist;
  assert.equal(f.service.read(f.task.id, {planId:first.planId}).closed, false);
  assert.equal(f.service.repository.runtime(first.planId).state, "idle");
  let turn = 0;
  const update = input => f.update({planId:first.planId, ...input},
    {...f.context, turnId:`turn:${++turn}`, instructionId:`follow-up:${turn}`}).checklist;
  const itemId = update({action:"add",text:"New"}).steps.at(-1).stepId;
  update({action:"edit",itemId,text:"Revised"});
  assert.equal(update({action:"move",itemId,position:0}).steps[0].text, "Revised");
  assert.equal(update({action:"status",itemId,status:"completed"}).completedCount, 1);
  const updated = update({action:"remove",itemId});
  assert.deepEqual(updated.steps, first.steps);
  assert.equal(updated.instructionId, first.instructionId);
  assert.equal(updated.anchorTurnId, first.anchorTurnId);
  assert.equal(f.service.read(f.task.id).planId, second.planId);
  assert.equal(f.service.read(f.task.id).revision, second.revision);
  assert.equal(f.store.getItems(f.logical.legacySessionId).filter(i=>i.type==="executionChecklist").length, 2);
});

test("a follow-up cannot change fixed scope or replace a paused plan", async t => {
  const f = await fixture(t);
  const other = {...f.context,turnId:"answer",instructionId:"answer"};
  const fixed = f.update({action:"create",fixed:true,steps:[{text:"Original"}]}).checklist;
  assert.throws(() => f.update({action:"add",planId:fixed.planId,text:"extra"},other),{code:"CHECKLIST_FIXED_SCOPE"});
  assert.throws(() => f.update({action:"create",planId:fixed.planId,steps:[{text:"new"}]},other),{code:"CHECKLIST_FIXED_SCOPE"});
  const plan = f.create().checklist;
  f.service.control(f.task.id,{action:"pause",planId:plan.planId,expectedRevision:plan.revision},{authenticated:true});
  assert.throws(() => f.update({action:"create",planId:plan.planId,steps:[{text:"new"}]},other),
    {code:"CHECKLIST_CONTINUATION_RETIRED"});
  assert.equal(f.service.repository.runtime(plan.planId).state,"paused_user");
});

test("SQLite reopen retains progress and dedup receipts without any continuation", async t => {
  const dir = await mkdtemp(join(tmpdir(), "corptie-checklist-restart-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "state.sqlite");
  const f = await fixture(t, "codex-app-server", dbPath); f.create();
  const child = f.store.createWorkerSession({ projectId: f.task.project_id, parentWorkerSessionId: f.task.id, mainAgentId: f.task.role_id, title: "Durable_child" });
  f.update({ action: "assign", itemIds: [f.service.read(f.task.id).steps[0].stepId], workerSessionId: child.id });
  const value = f.service.read(f.task.id), command = { action: "status", planId: value.planId, itemId: value.steps[0].stepId,
    status: "completed", operationId: "durable-completion", expectedRevision: value.revision };
  f.update(command);
  const dispatched = { context: sessionToolTestContext(f.store, {sessionId:f.task.id,providerBindingId:f.context.bindingId}),
    invocationId:"persistent-add",arguments:{ action:"add",planId:value.planId,steps:[{text:"Persist"}] } };
  const receipt = executeChecklistTool(f.service, dispatched);
  // A second real connection exercises durable state rather than a JS cache.
  const reopened = new CorptieStore({ dbPath, configPath: "/unused-checklist-reopened-config", manageProcessEnvironment: false });
  await reopened.initialize({ resolveDataPath: false }); t.after(() => reopened.close());
  const service = new ExecutionChecklistService({ store: reopened, mailbox: new SessionMailboxService({ store: reopened }), clock: () => "2026-11-03T00:00:00.000Z" });
  assert.equal(service.read(f.task.id).completedCount, 1);
  assert.equal(service.read(f.task.id).steps[0].assignment.workerSessionId, child.id);
  assert.equal(service.mutate(f.task.id, command, f.context).receipt.revision, 3);
  const replay = executeChecklistTool(service, dispatched);
  assert.equal(replay.replayed,true);
  assert.deepEqual(replay.affectedItemIds,receipt.affectedItemIds);
  assert.equal(replay.totalSteps,4);
  assert.equal(reopened.selectAll("SELECT * FROM execution_checklist_continuations").length, 0);
});

test("desktop HTTP mutations require local user authority and preview remains read-only", async t => {
  const f = await fixture(t); f.create(); let preview = false;
  const server = createServer((request, response) => handleExecutionChecklistHttp({ request, response,
    url: new URL(request.url, "http://localhost"), service: f.service, preview,
    sendJson: (res, status, value) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); },
    readJson: async req => { let body = ""; for await (const chunk of req) body += chunk; return JSON.parse(body); } }));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/worker-sessions/${encodeURIComponent(f.task.id)}/execution-checklist`;
  assert.equal((await fetch(url, { headers: { Origin: "https://external.invalid" } })).status, 403);
  assert.equal((await fetch(url, { headers: { "x-corptie-agent-id": "role" } })).status, 403);
  const snapshot = await (await fetch(url)).json(); assert.equal(snapshot.checklist.steps.length, 3);
  assert.equal(snapshot.checklist.workerSessionId, f.logical.logicalSessionId);
  const canonical = await (await fetch(url.replace("/worker-sessions/", "/sessions/"))).json();
  assert.equal(canonical.logicalSessionId, f.task.id);
  assert.equal(canonical.checklist.planId, snapshot.checklist.planId);
  assert.equal(handleExecutionChecklistHttp({url:new URL(url.replace("/worker-sessions/","/tasks/"))}),false);
  assert.equal(snapshot.checklist.authorizationRef, undefined);
  preview = true;
  assert.equal((await fetch(url, { method: "POST", body: "{}" })).status, 403);
  preview = false;
  const add = { action: "add", text: "User addition", operationId: "http-add", expectedRevision: 1 };
  assert.equal((await fetch(url, { method: "POST", body: JSON.stringify(add) })).status, 400);
  const planId = snapshot.checklist.planId;
  const response = await fetch(url, { method: "POST", body: JSON.stringify({ ...add, planId }) });
  assert.equal(response.status, 200); assert.equal((await response.json()).checklist.steps.length, 4);
  const closed = await fetch(url, { method: "POST", body: JSON.stringify({ action: "close", planId, operationId: "http-close", expectedRevision: 2 }) });
  assert.equal(closed.status, 200);
  assert.equal((await closed.json()).checklist.closed, true);
});

test("model tool creates through authenticated binding and returns bounded remaining pages", async t => {
  const f = await fixture(t);
  const metadata = sessionToolTestContext(f.store, { sessionId: f.logical.logicalSessionId, providerBindingId: f.context.bindingId });
  const response = executeChecklistTool(f.service, { context: metadata, invocationId: "tool-create", arguments: { action: "create", steps: Array.from({ length: 100 }, (_, index) => ({ text: `Project ${index}` })) } });
  assert.equal(response.totalSteps, 100); assert.equal(response.checklist.steps.length, 8);
  assert.equal(response.remaining.length, 8); assert.equal(response.checklist.authorizationRef, undefined);
  const page = executeChecklistTool(f.service, { context: metadata, arguments: { action: "get", offset: 20, limit: 10 } });
  assert.equal(page.checklist.steps[0].text, "Project 20"); assert.equal(page.nextOffset, 30);

});

for (const provider of ["codex-app-server", "claude-sdk", "openclacky", "antigravity"]) {
  test(`${provider}: checklist records obstacles and completion without execution controls`, async t => {
    const f = await fixture(t, provider); f.create();
    const plan = f.service.read(f.task.id);
    assert.equal(plan.expiresAt, undefined);
    assert.equal(plan.remainingTurns, undefined);
    f.setDate("2030-01-01T00:00:00Z"); f.unsupported();
    f.mailbox.setPaused(f.logical.logicalSessionId, true);
    f.update({ action: "status", itemId: plan.steps[0].stepId, status: "blocked", reason: "Waiting for dependency" });
    f.update({ action: "status", planId: plan.planId, itemId: plan.steps[1].stepId, status: "inProgress" },
      { ...f.context, turnId: "follow-up", instructionId: "follow-up" });
    assert.equal(f.service.read(f.task.id).lifecycle, "active");
    assert.equal(f.service.read(f.task.id).stopReason, null);
    for (const step of plan.steps) f.update({ action: "status", itemId: step.stepId, status: "completed" });
    assert.equal(f.service.read(f.task.id).lifecycle, "completed");
    f.update({ action: "status", itemId: plan.steps[0].stepId, status: "pending" });
    assert.equal(f.service.read(f.task.id).lifecycle, "active");
    assert.equal(f.wakes.length, 0);
    assert.equal(f.store.selectAll("SELECT * FROM execution_checklist_continuations").length, 0);
    assert.equal(f.service.onTerminal, undefined);
    assert.equal(f.service.pauseSession, undefined);
  });
}

test("old stopped states are ignored without modifying progress or resuming anything", async t => {
  const f = await fixture(t); f.create();
  for (const lifecycle of ["blocked", "paused", "cancelled"]) {
    const old = { ...f.service.read(f.task.id), lifecycle, stopReason: "CHECKLIST_EXPIRED", expiresAt: "2000-01-01", remainingTurns: 0 };
    f.store.db.run("UPDATE execution_checklist_plans SET body_json=? WHERE worker_session_id=?", [JSON.stringify(old), f.task.id]);
    assert.equal(f.service.read(f.task.id).lifecycle, "active");
    assert.equal(f.service.display(old).stopReason, null);
    f.update({ action: "edit", itemId: old.steps[0].stepId, text: "Project still editable" });
    assert.equal(f.wakes.length, 0);
  }
});

test("retirement removes only unsent legacy checklist messages, leaving ordinary and running work intact", async t => {
  const f = await fixture(t); f.create();
  for (const id of ["legacy", "ordinary", "running"]) {
    f.store.enqueueAgentTask({ operationId: id, agentId: f.store.getSession(f.logical.legacySessionId).agentId,
      sessionId: f.logical.legacySessionId, kind: "user", priority: 0, text: "Project",
      source: id === "ordinary" ? { type: "desktop" } : { checklistWorkerSessionId: f.task.id } });
  }
  f.store.claimAgentTask("running");
  f.service.retireLegacyContinuations(); f.service.retireLegacyContinuations();
  assert.equal(f.store.getAgentTask("legacy").status, "cancelled");
  assert.equal(f.store.getAgentTask("ordinary").status, "queued");
  assert.equal(f.store.getAgentTask("running").status, "running");
  assert.equal(f.service.read(f.task.id).lifecycle, "active");
});

test("assignment supports many items per child, reassignment and removal without controlling child execution", async t => {
  const f = await fixture(t); f.create();
  const makeChild = title => f.store.createWorkerSession({ projectId: f.task.project_id, parentWorkerSessionId: f.task.id,
    mainAgentId: f.task.role_id, title });
  const child = makeChild("API"), other = makeChild("UI");
  const ids = f.service.read(f.task.id).steps.slice(0, 2).map(s => s.stepId);
  f.update({ action: "assign", itemIds: ids, workerSessionId: child.id });
  let shown = f.service.display(f.service.read(f.task.id));
  assert.deepEqual(shown.steps.slice(0, 2).map(s => s.assignment.title), ["API", "API"]);
  assert.equal(shown.completedCount, 0);
  const stored = JSON.parse(f.store.selectOne("SELECT body_json FROM execution_checklist_plans WHERE worker_session_id=?", [f.task.id]).body_json);
  assert.equal(stored.steps[0].assignment.workerSessionId, child.id);
  assert.equal(stored.steps[0].assignment.executionRevision, 0);
  assert.ok(stored.steps[0].assignment.assignedAt);
  f.update({ action: "edit", itemId: ids[0], text: "Changed definition" });
  assert.equal(f.service.read(f.task.id).steps[0].assignment.workerSessionId, child.id);
  f.update({ action: "assign", itemId: ids[0], workerSessionId: other.id });
  f.update({ action: "unassign", itemIds: [ids[1]] });
  shown = f.service.display(f.service.read(f.task.id));
  assert.equal(shown.steps[0].assignment.title, "UI");
  assert.equal(shown.steps[1].assignment, undefined);
  assert.equal(f.store.getWorkerSession(child.id).lifecycle_state, "todo");
  assert.equal(f.wakes.length, 0);
  const before = f.service.read(f.task.id);
  assert.throws(() => f.update({ action: "assign", itemIds: [ids[0], "missing"], workerSessionId: child.id }), /ITEM_NOT_FOUND/);
  assert.deepEqual(f.service.read(f.task.id), before);
  assert.throws(() => f.update({ action: "assign", itemIds: ids, workerSessionId: f.task.id }), /SCOPE_INVALID/);
});

test("missing linked sessions do not prevent checklist display or progress edits", async t => {
  const f = await fixture(t); f.create();
  const value = f.service.read(f.task.id);
  value.steps[0].assignment = { workerSessionId: "session:gone" };
  f.service.save(value);
  assert.equal(f.service.display(f.service.read(f.task.id)).steps[0].assignment.status, "unavailable");
  f.update({ action: "status", itemId: value.steps[1].stepId, status: "completed" });
  assert.equal(f.service.read(f.task.id).completedCount, 1);
});

test("successive batches preserve closed history and never control model execution", async t => {
  const f = await fixture(t); f.create();
  const first = f.service.read(f.task.id);
  f.update({ action: "status", itemId: first.steps[0].stepId, status: "completed" });
  const command = { action: "create", planId: first.planId, steps: [{ text: "Second batch" }],
    expectedRevision: f.service.read(f.task.id).revision, operationId: "second-batch" };
  const second = f.update(command).checklist;
  assert.notEqual(second.planId, first.planId);
  assert.equal(second.closed, false);
  assert.equal(second.steps[0].text, "Second batch");
  f.update(command);
  let history = f.store.getItems(f.logical.legacySessionId).filter(i => i.type === "executionChecklist");
  assert.equal(history.length, 2);
  const previous = history.find(i => i.id === first.planId).executionPlan;
  assert.equal(previous.closed, true);
  assert.equal(previous.completedCount, 1);
  assert.equal(previous.steps.length, 3);
  f.update({ action: "close" });
  assert.equal(f.service.read(f.task.id).closed, true);
  assert.equal(f.service.read(f.task.id).steps[0].status, "pending");
  f.update({ action: "status", itemId: second.steps[0].stepId, status: "completed" });
  assert.equal(f.service.read(f.task.id).closed, true);
  f.create();
  const third = f.service.read(f.task.id);
  assert.notEqual(third.planId, second.planId);
  assert.equal(third.closed, false);
  assert.equal(f.wakes.length, 0);
  assert.equal(f.store.getSession(f.logical.legacySessionId).status, "running");
});

test("manual close and closed batch history survive a SQLite reopen", async t => {
  const dir = await mkdtemp(join(tmpdir(), "corptie-checklist-batches-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "state.sqlite");
  const f = await fixture(t, "codex-app-server", dbPath); f.create();
  const first = f.service.read(f.task.id).planId;
  f.update({ action: "close" });
  f.create(); f.update({ action: "close" });
  const reopened = new CorptieStore({ dbPath, configPath: "/unused-batch-config", manageProcessEnvironment: false });
  await reopened.initialize({ resolveDataPath: false }); t.after(() => reopened.close());
  const service = new ExecutionChecklistService({ store: reopened });
  assert.equal(service.read(f.task.id).closed, true);
  const history = reopened.getItems(f.logical.legacySessionId).filter(i => i.type === "executionChecklist");
  assert.equal(history.length, 2);
  assert.equal(history.find(i => i.id === first).executionPlan.closed, true);
});

test('paired devices can read an exact plan, pause it idempotently, and cannot inject query parameters',async t=>{
  const f=await fixture(t);f.create();
  const {ClientDeviceAuthority}=await import('../src/application/clientDeviceAuthority.mjs');
  const {ClientDeviceGateway}=await import('../src/application/clientDeviceGateway.mjs');
  const dir=await mkdtemp(join(tmpdir(),'checklist-device-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const authority=new ClientDeviceAuthority(dir);await authority.initialize();
  const invite=authority.invite(),claim=authority.claim({...invite,name:'PlanPhone'});authority.approve(invite.pairingId,true);
  const credentials=await authority.exchange(claim);
  const gateway=new ClientDeviceGateway(authority,{executionChecklistService:f.service,sessionAPI:{workerSessionManagement:(_identity,id)=>{assert.equal(id,f.task.id);}}});
  const server=createServer((req,res)=>gateway.handle(req,res));await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>{server.closeAllConnections();server.close(r);}));
  const url=`http://127.0.0.1:${server.address().port}/client/v1/worker-sessions/${encodeURIComponent(f.task.id)}/execution-checklist`;
  const headers={authorization:`Bearer ${credentials.accessToken}`,'content-type':'application/json'};
  assert.equal((await fetch(url)).status,401);
  const plan=f.service.read(f.task.id),read=await fetch(`${url}?planId=${encodeURIComponent(plan.planId)}`,{headers});
  assert.equal(read.status,200);assert.equal((await read.json()).checklist.planId,plan.planId);
  assert.equal((await fetch(`${url}?unknown=true`,{headers})).status,403);
  const input={action:'pause',planId:plan.planId,expectedRevision:plan.revision,operationId:'phone:pause'};
  for(let i=0;i<2;i++)assert.equal((await fetch(url,{headers,method:'POST',body:JSON.stringify(input)})).status,200);
  assert.equal(f.service.repository.runtime(plan.planId).generation,1);
});

test("completing a checklist leaves the Session and its queued message intact without rewriting the pointer", async t => {
  const f = await fixture(t);
  f.create();
  const sessionId = f.logical.legacySessionId;
  const plan = f.service.read(f.task.id);
  f.store.enqueueAgentTask({operationId:"next",sessionId,agentId:f.store.getSession(sessionId).agentId,
    text:"中英文",kind:"user",priority:100,source:{type:"desktop"}});
  f.store.db.run("CREATE TRIGGER no_pointer_update BEFORE UPDATE ON execution_checklists BEGIN SELECT RAISE(ABORT,'redundant pointer write'); END");
  for (const step of plan.steps) f.update({action:"status",itemId:step.stepId,status:"completed"});
  assert.equal(f.service.read(f.task.id).lifecycle,"completed");
  assert.equal(f.store.getSession(sessionId).archived,false);
  assert.equal(f.store.getLogicalSession(f.logical.logicalSessionId).archived,false);
  assert.equal(f.store.getAgentTask("next").status,"queued");
  assert.equal(f.store.selectOne("SELECT current_plan_id FROM execution_checklists WHERE worker_session_id=?",[f.task.id]).current_plan_id,plan.planId);
});

function boundTool(f) {
  const context = sessionToolTestContext(f.store, {sessionId:f.logical.logicalSessionId,providerBindingId:f.context.bindingId});
  return (args,invocationId) => executeChecklistTool(f.service,{context,arguments:args,invocationId});
}

test("independent tool creation ignores historical plan counters and only replace retires its exact target", async t => {
  const f = await fixture(t), tool = boundTool(f);
  let plan = f.create().checklist;
  for (const revision of [378,394,28,548]) {
    plan.revision = revision;
    f.service.save(plan);
    const previous = plan.planId;
    const created = tool({action:"create",steps:[{text:"独立工作"}]});
    assert.notEqual(created.checklist.planId,previous);
    assert.equal(tool({action:"get",planId:previous}).checklist.closed,false);
    plan = f.service.read(f.task.id);
    assert.equal(plan.planId, created.checklist.planId);
    assert.doesNotMatch(JSON.stringify(created),/"(?:revision|executionRevision|generation|operationId|receipt|stepId)"/);
  }
  const replaced = tool({action:"replace",planId:plan.planId,steps:[{text:"替换"}],fixed:true});
  assert.equal(tool({action:"get",planId:plan.planId}).checklist.closed,true);
  assert.throws(()=>tool({action:"add",planId:plan.planId,steps:[{text:"迟到"}]}),{code:"CHECKLIST_CONTINUATION_RETIRED"});
  assert.throws(()=>tool({action:"add",planId:replaced.checklist.planId,steps:[{text:"扩项"}]}),{code:"CHECKLIST_FIXED_SCOPE"});
  assert.throws(()=>tool({action:"get",planId:"missing"}),{code:"CHECKLIST_NOT_FOUND"});
});

test("host dispatches, no-ops and interleaved item changes never duplicate or resurrect items", async t => {
  const f = await fixture(t), tool = boundTool(f);
  const initial = tool({action:"create",steps:[{text:"A"}]});
  const {planId} = initial.checklist;
  const add = {action:"add", planId, steps:[{text:"同名"}],limit:1};
  const one = tool(add, "one"), two = tool(add, "two");
  const itemId = one.affectedItemIds[0];
  assert.equal(one.checklist.steps.length,1);
  assert.equal(one.item.itemId,itemId);
  assert.notEqual(itemId,two.item.itemId);
  const complete = {action:"status",planId,itemId,status:"completed",requiresUser:false,reason:"已完成"};
  assert.equal(tool(complete).effect,"applied");
  assert.equal(tool({...complete,itemId:two.item.itemId}).checklist.completedCount,2);
  const changes = f.changes.length, revision = f.service.read(f.task.id).revision;
  assert.equal(tool(complete).effect,"unchanged");
  assert.equal(tool({...complete,status:"inProgress"}).item.status,"completed");
  assert.equal(tool({action:"edit",planId,itemId,text:"同名"}).effect,"unchanged");
  assert.equal(tool(add,"one").replayed,true);
  assert.equal(f.changes.length,changes);
  assert.equal(f.service.read(f.task.id).revision,revision);
  assert.throws(()=>tool({...add,steps:[{text:"改写"}]},"one"),{code:"CHECKLIST_OPERATION_CONFLICT"});
  assert.equal(tool({action:"edit",planId,itemId,condition:"新验收条件"}).item.status,"pending");
  tool({action:"remove",planId,itemId});
  assert.throws(()=>tool(complete),{code:"CHECKLIST_ITEM_NOT_FOUND"});
  const replay = tool(add,"one");
  assert.equal(replay.totalSteps,2);
  assert.equal(replay.item,undefined);
  assert.deepEqual(replay.affectedItemIds,[itemId]);
  assert.equal(tool({action:"get"}).checklist.steps[1].status,"completed");
});

test("atomic add validates the entire array, dependencies, maximum size and Unicode text", async t => {
  const f = await fixture(t), tool = boundTool(f);
  const {planId,steps} = tool({action:"create",steps:[{text:"一".repeat(2000)}]}).checklist;
  const add = steps => tool({action:"add",planId,steps,limit:1});
  assert.throws(()=>add([{text:"B"},{text:"C",dependsOnStepIds:["outside"]}]),{code:"CHECKLIST_INVALID_DEPENDENCY"});
  assert.throws(()=>add([{text:"B"},{text:"字".repeat(2001)}]),{code:"CHECKLIST_INVALID_TEXT"});
  assert.equal(tool({action:"get"}).totalSteps,1);
  const batch = add(Array.from({length:199},(_,i)=>({text:String(i),dependsOnStepIds:[steps[0].itemId]})));
  assert.equal(batch.totalSteps,200);
  assert.equal(batch.affectedItemIds.length,199);
  assert.equal(batch.checklist.steps.length,1);
  assert.throws(()=>add([{text:"多余"}]),{code:"CHECKLIST_TOO_MANY_ITEMS"});
  const tail = tool({action:"get",planId,offset:199,limit:50});
  assert.equal(tail.nextOffset,null);
  const itemId = tail.checklist.steps[0].itemId;
  assert.equal(itemId,batch.affectedItemIds.at(-1));
  assert.throws(()=>tool({action:"status",planId,itemId,status:"completed"}),{code:"CHECKLIST_PREREQUISITES_PENDING"});
  assert.throws(()=>tool({action:"edit",planId,itemId:steps[0].itemId,dependsOnStepIds:[itemId]}),{code:"CHECKLIST_DEPENDENCY_CYCLE"});
  tool({action:"status",planId,itemId:steps[0].itemId,status:"completed"});
  const result = tool({action:"status",planId,itemId,status:"completed",requiresUser:false});
  assert.equal(result.item.itemId,itemId);
  assert.equal(result.checklist.completedCount,2);
  assert.equal(result.remainingCount,198);
  assert.equal(result.remaining.length,8);
});

test("fixed and paused tool plans retain ordering, scope and the user's stop across writes",async t=>{
  const f=await fixture(t),tool=boundTool(f);
  const {planId,steps}=tool({action:"create",fixed:true,steps:[{text:"A"},{text:"B"}]}).checklist;
  const status=(item,status)=>tool({action:"status",planId,itemId:item.itemId,status});
  for(const state of ["inProgress","completed"])
    assert.throws(()=>status(steps[1],state),{code:"CHECKLIST_PREREQUISITES_PENDING"});
  f.service.control(f.task.id,{action:"pause",planId,expectedRevision:f.service.read(f.task.id).revision},{authenticated:true});
  assert.equal(status(steps[0],"completed").checklist.continuation.state,"paused_user");
  assert.throws(()=>tool({action:"replace",planId,steps:[{text:"C"}]}),{code:"CHECKLIST_FIXED_SCOPE"});
  const auth=sessionToolTestContext(f.store,{sessionId:f.task.id,providerBindingId:f.context.bindingId});
  assert.throws(()=>executeChecklistTool(f.service,{context:{...auth,metadata:{...auth.metadata,providerBindingId:"retired"}},
    arguments:{action:"get",planId}}),{code:"CHECKLIST_SESSION_LEASE_CHANGED"});
  assert.equal(f.service.read(f.task.id).completedCount,1);
});

// Synthetic requests match the aggregate action and error counts, not the
// exact pairing of each action and cause. No production data is replayed.
test("the 51 historical checklist failures map to explicit outcomes on the new contract",async t=>{
  const f=await fixture(t), tool=boundTool(f);
  const validate=new Ajv({strict:false}).compile(executionChecklistDynamicTools[0].inputSchema);
  const steps=[{text:"检查"},{text:"验收"}];
  let accepted=0, rejected=0;
  const accept=args=>{
    assert.equal(validate(args),true,JSON.stringify(args));
    const result=tool(args);
    accepted++;
    return result;
  };
  const invalid=args=>{assert.equal(validate(args),false);rejected++;};
  const original=f.create().checklist;
  const planId=original.planId,itemId=original.steps[0].stepId;
  for(const revision of [378,394,28,548]){
    const previous=f.service.read(f.task.id);
    previous.revision=revision;
    f.service.save(previous);
    accept({action:"create",steps});
  }
  for(let i=0;i<5;i++) accept({action:"create",steps});
  invalid({action:"create",steps:[{text:"旧字段",phase:"verification"}]});
  const add={action:"add",planId,steps:[{text:"追加"}]};
  const status={action:"status",planId,itemId,status:"inProgress"};
  for(let i=0;i<12;i++){
    const result=accept({...status,reason:"继续 "+i});
    assert.equal(result.checklist.planId,planId);
  }
  for(let limit=1;limit<=13;limit++) accept({...(limit<=10 ? add : status),limit});
  invalid({...status,limit:100});
  for(let i=0;i<5;i++) accept({...status,requiresUser:false,status:i%2?"pending":"inProgress"});
  for(let size=1;size<=5;size++) accept({...add,steps:Array.from({length:size},()=>({text:"追加"}))});
  const before=tool(add).item;
  tool(add);
  accept({...status,itemId:before.itemId});
  const fixed=tool({action:"create",fixed:true,steps}).checklist;
  for(const state of ["inProgress","completed"]){
    assert.throws(()=>tool({...status,planId:fixed.planId,itemId:fixed.steps[1].itemId,status:state}),
      {code:"CHECKLIST_PREREQUISITES_PENDING"});
    rejected++;
  }
  accept({...status,status:"completed",reason:"目检完成"});
  const another=accept(add);
  assert.notEqual(another.item.itemId,before.itemId);
  assert.deepEqual({accepted,rejected},{accepted:47,rejected:4});
});
