import test from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv';
import {coordinationProgressSchema,projectCoordinationAssignment,projectCoordinationProgress} from '../src/application/coordinationProgressProjection.mjs';
const row=(id,dispatchState,extra={})=>({assignmentId:id,title:id,dispatchState,updatedAt:'2026-11-04T00:00:00Z',...extra});
const batch=assignments=>projectCoordinationProgress({batchId:'batch:one',parentSessionId:'logical:parent',revision:1,
 updatedAt:'2026-11-04T00:00:00Z',assignments});
test('delivery contention waits without displaying a failed task or a user decision', () => {
  for (const state of [{deliveryState:'waiting',deliveryErrorCode:'TASK_HIERARCHY_BUSY'},
    {reclamationError:'REPOSITORY_COMMIT_IN_PROGRESS'}]) {
    assert.equal(projectCoordinationAssignment(row('a','completed',state)).state, 'waiting_dependency');
  }
  assert.equal(projectCoordinationAssignment(row('a','completed',{reclamationError:'GIT_ARTIFACT_POLICY_REJECTED · nested/README.md'})).state, 'blocked');
});
test('finished model executions and unknown data never imply delivery or acceptance',()=>{
 assert.equal(projectCoordinationAssignment(row('a','completed')).state,'idle');
 assert.equal(projectCoordinationAssignment(row('a','future-status')).state,'needs_attention');
 assert.equal(projectCoordinationAssignment(row('a','completed',{deliveryVerified:true})).state,'delivered');
 assert.equal(projectCoordinationAssignment(row('a','completed',{acceptanceVerified:true})).state,'accepted');
 assert.equal(projectCoordinationAssignment(row('a','running',{inconsistent:true})).state,'needs_attention');
 assert.equal(projectCoordinationAssignment(row('a','unknown')).state,'needs_attention');
});
test('prepared preview prioritizes blockers and counts all assignments without rendering the entire list',()=>{
 const result=batch([row('a','completed',{deliveryVerified:true}),row('b','running'),row('c','failed'),
  row('d','queued',{waitingInput:true}),row('e','waiting_workspace')]);
 assert.equal(result.total,5);assert.equal(result.items.length,3);assert.equal(result.hasMore,true);
 assert.deepEqual(result.items.map(item=>item.assignmentId),['d','c','b']);
 assert.equal(result.counts.delivered,1);assert.equal(result.counts.preparing,1);
 assert.equal(Object.values(result.counts).reduce((a,b)=>a+b),5);
});
test('stable identities keep preview deterministic and duplicate assignments are rejected',()=>{
 const a=row('a','running'),b=row('b','running');
 assert.deepEqual(batch([a,b]),batch([b,a]));
 assert.throws(()=>batch([a,a]),/Duplicate coordination assignment/);
 assert.equal(batch([]).total,0);assert.equal(batch([]).hasMore,false);
});
test('projection bounds a large batch preview and does not rewrite input authority',()=>{
 const input=Array.from({length:2000},(_,i)=>Object.freeze(row('a'+i,'queued')));
 const result=batch(input);assert.equal(result.items.length,3);assert.equal(result.total,2000);
 assert.equal(result.counts.queued,2000);assert.equal(input[0].dispatchState,'queued');
});

test('delivery and cleanup phases preserve truthful progress rather than stale dispatch failure',()=>{
 const delivery=projectCoordinationAssignment(row('delivery','completed',{phase:'delivery',deliveryState:'running'}));
 assert.equal(delivery.state,'running');assert.equal(delivery.phase,'delivery');
 const blocked=projectCoordinationAssignment(row('cleanup','completed',{phase:'reclamation',deliveryState:'blocked'}));
 assert.equal(blocked.state,'blocked');assert.equal(blocked.phase,'reclamation');
 const shadow=projectCoordinationAssignment(row('followup','blocked',{phase:'shadow',previousExecutionStatus:'completed'}));
 assert.equal(shadow.previousExecutionStatus,'completed');assert.equal(shadow.state,'blocked');
});
test('continuation states are distinct from user questions and included in counts/schema',()=>{
 for(const [continuationState,state] of [['paused_user','paused'],['paused_budget','paused'],['queued','continuation_queued'],['waiting_dependency','waiting_dependency'],['needs_attention','needs_attention']]){
  const result=batch([row('a','completed',{continuationState})]);assert.equal(result.items[0].state,state);assert.equal(result.counts[state],1);
  assert.ok(new Ajv({strict:false}).compile(coordinationProgressSchema)(result));
 }
});

test('a reclamation request keeps pauses and exposes a cancelled review',()=>{
  const base={reclamationRequested:true,phase:'shadow'};
  assert.equal(projectCoordinationAssignment(row('a','queued',{...base,continuationState:'paused_user'})).state,'paused');
  const cancelled=projectCoordinationAssignment(row('b','waiting_dispatch',{...base,mailboxWorkStatus:'cancelled'}));
  assert.equal(cancelled.state,'blocked');
  assert.match(cancelled.reason,/已取消/);
  const failedCleanup=projectCoordinationAssignment(row('c','completed',{...base,deliveryVerified:true,reclamationError:'PURGE_FAILED'}));
  assert.equal(failedCleanup.state,'blocked');
});

test('admitted reclamation with no queued or running work exposes the missing operation',()=>{
  const item=projectCoordinationAssignment(row('a','completed',{reclamationRequested:true}));
  assert.equal(item.state,'blocked');
  assert.match(item.reason,/缺少.*交付作业/);
  assert.equal(projectCoordinationAssignment(row('a','completed',{reviewStatus:'reviewing'})).state,'reviewing');
});

test('completed child turn with a reserved verification shows missing launch receipt',()=>{
 const projected=projectCoordinationAssignment(row('v','completed',{phase:'execution',verificationStatus:'reserved'}));
 assert.equal(projected.phase,'verification');
 assert.equal(projected.state,'blocked');
 assert.match(projected.reason,/启动回执/);
});

test('live execution and explicit decisions supersede dispatch bookkeeping', () => {
  const base = {phase:'execution', continuationState:'needs_attention'};
  assert.equal(projectCoordinationAssignment(row('a','running',{...base,executionState:'running'})).state,'running');
  const verified=projectCoordinationAssignment(row('a','running',{...base,inconsistent:true,operationStatus:'completed',verificationStatus:'passed'}));
  assert.deepEqual([verified.phase,verified.state],['verification','idle']);
  assert.equal(projectCoordinationAssignment(row('a','running',{...base,waitingInput:true})).state,'waiting_input');
  assert.equal(projectCoordinationAssignment(row('a','running',{phase:'execution',executionState:'blocked'})).state,'blocked');
  assert.equal(projectCoordinationAssignment(row('a','completed',{phase:'delivery',deliveryState:'waiting',deliveryErrorCode:'CHILD_DELIVERY_CONFLICT_DECISION'})).state,'waiting_input');
});

test("one refresh projects each fact once and keeps the delivery identity out of the public snapshot", async () => {
  const { CoordinationProgressService } = await import("../src/application/coordinationProgressService.mjs");
  const saved = [];
  let snapshot, projections = 0;
  const records = {
    batch: () => ({ batch_id: "b", parent_worker_session_id: "parent", source_session_id: "source",
      source_turn_id: "turn", revision: 0, created_at: "2026-11-04T00:00:00Z" }),
    updateAssignment: data => saved.push(JSON.parse(data)),
    updateSnapshot: (_, data) => { snapshot = JSON.parse(data); },
    sourceTimelineItem: () => null
  };
  const service = new CoordinationProgressService({
    records: { coordinationProgress: records },
    getLogicalSession: () => ({ legacySessionId: "parent" }),
    getSession: () => ({ id: "parent", workerSessionId: "parent" }),
    runInTransaction: fn => fn(), upsertTimelineItemProjection() {}, scheduleSave() {}
  });
  const fact = row("child", "running", { phase: "delivery", deliveryState: "running", deliveryOperationId: "private" });
  Object.defineProperty(fact, "previousExecutionStatus", { get() { projections++; return null; } });
  service.facts = () => [fact];
  service.publishAttention = () => assert.fail("running delivery does not require user input");
  const projected = service.refresh("b");
  assert.equal(projections, 1);
  assert.equal(saved[0].deliveryOperationId, "private");
  assert.equal(Object.hasOwn(projected.items[0], "deliveryOperationId"), false);
  assert.equal(Object.hasOwn(snapshot.items[0], "deliveryOperationId"), false);
});
