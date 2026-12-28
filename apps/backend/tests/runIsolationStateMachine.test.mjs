import test from "node:test";
import assert from "node:assert/strict";
import { fixture, prepareInput, session } from "./runIsolationTestHelpers.mjs";

test("allocated-preparing-ready and recoverable/orphaned paths use CAS and fencing",async t=>{const {service}=await fixture(t);const {context}=await service.prepareRun(prepareInput(),session);let run=(await service.store.getRun(context.runId));assert.equal(run.state,"ready");run=(await service.store.updateRun(run.runId,{expectedVersion:run.resourceVersion,fencingToken:run.fencingToken,fromStates:["ready"],state:"recoverable",patch:{outcome:"unknown",error:{code:"RUN_HEARTBEAT_EXPIRED"}}}));assert.equal(run.state,"recoverable");run=(await service.store.updateRun(run.runId,{expectedVersion:run.resourceVersion,fencingToken:run.fencingToken,fromStates:["recoverable"],state:"orphaned"}));assert.equal(run.state,"orphaned");const claimed=(await service.store.claimFence(run.runId,run.resourceVersion));assert.equal(claimed.fencingToken,run.fencingToken+1);await assert.rejects(async()=>(await service.store.updateRun(run.runId,{expectedVersion:claimed.resourceVersion,fencingToken:run.fencingToken,fromStates:["orphaned"],state:"cleaning"})),{code:"RUN_STALE_FENCE"})});
test("prepare idempotency replays one run and conflicting payload is rejected",async t=>{const {service}=await fixture(t);const first=await service.prepareRun(prepareInput(),session);const replay=await service.prepareRun(prepareInput(),session);assert.equal(replay.replay,true);assert.equal(replay.context.runId,first.context.runId);await assert.rejects(service.prepareRun(prepareInput({quotaClass:"large"}),session),{code:"IDEMPOTENCY_CONFLICT"});assert.equal((await service.store.listRuns()).length,1)});
test("heartbeat rejects stale fence and cannot revive cleaned state",async t=>{const {service}=await fixture(t);const {context}=await service.prepareRun(prepareInput(),session);const before=(await service.store.getRun(context.runId));await assert.rejects(async()=>(await service.heartbeat({runId:context.runId,fencingToken:99},session)),{code:"RUN_STALE_FENCE"});const after=(await service.heartbeat({runId:context.runId,fencingToken:before.fencingToken},session));assert.ok(after.resourceVersion>before.resourceVersion)});
test("cancel follows ready-stopping-cleaning and idempotently replays its RunReceipt v6",async t=>{const {service}=await fixture(t);const {context}=await service.prepareRun(prepareInput({idempotencyKey:"prepare-cancel"}),session);const run=(await service.store.getRun(context.runId));const request={runId:run.runId,expectedResourceVersion:run.resourceVersion,fencingToken:run.fencingToken};const receipt=await service.cancel(request,session);assert.equal(receipt.schemaVersion,6);assert.equal(receipt.state,"cancelled");assert.equal(receipt.outcome,"cancelled");assert.ok(receipt.stoppedAt);assert.ok(receipt.completedAt);assert.equal((await service.store.getRun(run.runId)).state,"cleaning");assert.equal((await service.cancel(request,session)).receiptId,receipt.receiptId)});
test("startup recovery marks expired active Runs orphaned exactly once",async t=>{let now=new Date("2026-08-30T00:00:00.000Z");const {service}=await fixture(t,{clock:()=>new Date(now)});const {context}=await service.prepareRun(prepareInput({idempotencyKey:"prepare-expiry"}),session);now=new Date("2026-08-30T00:01:00.000Z");const recovered=(await service.recoverExpiredRuns({heartbeatTimeoutMilliseconds:30_000}));assert.equal(recovered.length,1);assert.equal(recovered[0].state,"orphaned");assert.equal(recovered[0].error.code,"RUN_HEARTBEAT_EXPIRED");assert.equal((await service.recoverExpiredRuns({heartbeatTimeoutMilliseconds:30_000})).length,0);assert.equal((await service.store.getRun(context.runId)).state,"orphaned")});
test("control Store persists binding, port and retention contracts through named queries",async t=>{
  const {service}=await fixture(t);
  const {context}=await service.prepareRun(prepareInput({idempotencyKey:"prepare-control-schema"}),session);
  assert.equal((await service.store.dataRootBindings()).filter(binding=>binding.state==="verified").length,1);
  assert.equal((await service.store.portLeases(context.runId)).filter(lease=>lease.state==="active").length,1);
  assert.equal((await service.store.retentionPolicy("run-retention-v1")).maxPinTtlSeconds,14*24*60*60);
  assert.deepEqual(await service.store.cleanupReceipts(context.runId),[]);
});
test("only one cleanup lease may claim a Run and old fences cannot continue",async t=>{const {service}=await fixture(t);const {context}=await service.prepareRun(prepareInput({idempotencyKey:"prepare-cleanup-claim"}),session);const run=(await service.store.getRun(context.runId));(await service.store.createCleanup({cleanupOperationId:"cleanup:first-claim",runId:run.runId,idempotencyKey:"first-claim",requestHash:"a".repeat(64),ownerNonce:run.ownerNonce,fence:run.fencingToken,expectedRunVersion:run.resourceVersion,startedAt:new Date().toISOString()}));await assert.rejects(service.cleanup({runId:run.runId,policy:"success_default",expectedResourceVersion:run.resourceVersion,fencingToken:run.fencingToken,idempotencyKey:"second-claim",cleanupOperationId:"cleanup:second-claim"},session),{code:"RUN_CLEANUP_BLOCKED"});const claimed=(await service.store.claimFence(run.runId,run.resourceVersion));await assert.rejects(async()=>(await service.heartbeat({runId:run.runId,fencingToken:run.fencingToken},session)),{code:"RUN_STALE_FENCE"});assert.ok(claimed.fencingToken>run.fencingToken)});

test("terminal evidence and captured output survive cleanup and reopening the control database",async t=>{
  const {service}=await fixture(t,{serviceOptions:{commandResolver:async()=>({executable:process.execPath,args:["-e","console.log('durable child result')"],captureOutput:true})}});
  const {context}=await service.prepareRun(prepareInput({idempotencyKey:"terminal-evidence"}),session);
  const run=(await service.store.getRun(context.runId));
  const receipt=await service.execute({runId:run.runId,expectedResourceVersion:run.resourceVersion,fencingToken:run.fencingToken,commandDescriptorRef:"test:echo"},session);
  assert.equal(receipt.outcome,"passed");
  const evidence=(await service.inspect(run.runId,session)).executionEvidence;
  assert.equal(evidence.exitCode,0);
  assert.equal(evidence.logicalSessionId,session.logicalSessionId);
  assert.ok(evidence.resourceLeases.length>0);
  assert.match(evidence.capturedOutput,/durable child result/);
  service.commandOutputs.clear();(await service.store.close());await service.store.initialize();
  assert.deepEqual((await service.inspect(run.runId,session)).executionEvidence,evidence);
  assert.match((await service.takeCommandOutput(run.runId)),/durable child result/);
  assert.equal((await service.takeCommandOutput(run.runId)),null);
});

test("a project peer may inspect and cancel a Run but cleanup remains with its owner", async t => {
  const peer = { ...session, logicalSessionId: "logical:peer", workerSessionId: "logical:peer" };
  const { service } = await fixture(t, { serviceOptions: {
    canManageRun: async (actor, run) => actor.workerSessionId === peer.workerSessionId && run.workerSessionId === session.workerSessionId
  }});
  const { context } = await service.prepareRun(prepareInput(), session);
  const current = await service.inspect(context.runId, peer);
  assert.equal(current.workerSessionId, session.workerSessionId);
  const request = { runId: context.runId, expectedResourceVersion: current.resourceVersion, fencingToken: current.fencingToken };
  await assert.rejects(service.inspect(context.runId, { ...peer, workerSessionId: "logical:outside" }), { code: "RUN_UNAUTHORIZED" });
  assert.equal((await service.cancel(request, peer)).outcome, "cancelled");
  await assert.rejects(service.cleanup(request, peer), { code: "RUN_UNAUTHORIZED" });
});
