import assert from "node:assert/strict";
import test from "node:test";
import { projectNativeBusinessDocument, nativeBusinessModuleCard, nativeBusinessEnvelope } from "../src/application/detailNativeBusinessProjection.mjs";
import { validateNativeBusinessDocument } from "../src/application/detailNativeBusinessContract.mjs";

const action = available => ({ available, reason: available ? null : "TASK_MAX_DEPTH_EXCEEDED" });
const summary = {
  version: 1, rootWorkerSessionId: "logical:parent", depth: 1, revision: 4, childCount: 0,
  completedChildCount: 0, activeChildCount: 0, deliveryWorktreeId: "worktree:child", bindingRevision: 1,
  actions: { createChild: action(false) },
  acceptance: { state: "not_applicable", receiptId: null, testedHeadOid: null, reason: null }
};
const hierarchy = {
  version: 1, role: "child", workerSessionId: "logical:child", rootWorkerSessionId: "logical:parent",
  parentWorkerSessionId: "logical:parent", parentWorktreeId: "worktree:parent", hierarchyRevision: 4, bindingRevision: 1,
  comparison: { kind: "parent", worktreeId: "worktree:parent", branchName: "delivery-parent", headOid: "a".repeat(40), ahead: 2, behind: 1, merged: false },
  childCount: 0, integratedChildCount: null,
  actions: { createChild: action(false), mergeChildren: action(false), syncChildren: action(false),
    mergeToParent: action(true), syncFromParent: action(true), syncFromMain: action(false), promoteToMain: action(false) }
};

test("session, project and task details omit provider cards and editors even with old results", () => {
  for (const sessionKind of ["assistantChat", "projectChat", "worker"]) {
    const scope = { session: { sessionKind }, logicalSessionId: "logical:test",
      project: { id: "project:test", name: "Project" }, task: { id: "logical:test", title: "Task", revision: 1 } };
    const results = { provider: { state: "ready", data: { currentProviderId: "engine" } } };
    const document = projectNativeBusinessDocument(scope, results, "test-generation", { editors: true });
    assert.ok(document.cards.some(card => card.kind === "contextReferences"));
    assert.ok(!document.cards.some(card => card.kind === "provider"));
    assert.ok(!document.cards.some(card => card.actions.some(action => action.target?.resourceType === "provider")));
    assert.ok(!document.order.includes("business-provider"));
  }
});

test("Task detail accepts nullable dispatch reasons and preserves strict validation", () => {
  const scope = { session: { sessionKind: "worker" }, logicalSessionId: "logical:parent",
    task: { id: "logical:parent", title: "Parent", revision: 1, coordinationDispatches: [] } };
  for (const errorMessage of [undefined, null, "接收会话正忙，指令已排队"]) {
    scope.task.coordinationDispatches = [{ dispatchId: "dispatch:one", workerSessionId: "logical:child", title: "Child",
      status: errorMessage ? "waiting_dispatch" : "completed", errorCode: errorMessage ? "SESSION_BUSY" : null,
      ...(errorMessage === undefined ? {} : { errorMessage }) }];
    const document = projectNativeBusinessDocument(scope, {}, "dispatch-contract");
    const data = document.cards.find(card => card.kind === "taskInfo").data;
    assert.equal(data.coordinationDispatches[0].errorMessage, errorMessage);
    for (const patch of [{ errorMessage: 12 }, { undeclaredField: "invalid" }]) {
      const invalid = structuredClone(document);
      Object.assign(invalid.cards.find(card => card.kind === "taskInfo").data.coordinationDispatches[0], patch);
      assert.throws(() => validateNativeBusinessDocument(invalid), { code: "DETAIL_BUSINESS_INVALID" });
    }
  }
});

test("native Task card retains hierarchy and navigation to the actual parent Session", () => {
  const scope = { session: { sessionKind: "worker" }, logicalSessionId: "logical:child",
    task: { id: "logical:child", title: "Child", parent_logical_session_id: "logical:parent", revision: 1 },
    taskHierarchy: summary, parentSessionId: "logical:parent" };
  const document = projectNativeBusinessDocument(scope, {}, "test-generation");
  const card = document.cards.find(card => card.kind === "taskInfo");
  assert.deepEqual(card.data.hierarchy, summary);
  assert.equal(card.data.parentWorkerSessionId, "logical:parent");
  assert.equal(card.data.parentSessionId, "logical:parent");
  assert.ok(card.actions.some(action => action.operation === "resource.open" && action.target.id === "logical:parent" && action.target.resourceType === "session"));
  const invalid = structuredClone(document);
  invalid.cards.find(card => card.kind === "taskInfo").data.hierarchy.providerSpecificActor = "not-allowed";
  assert.throws(() => validateNativeBusinessDocument(invalid), { code: "DETAIL_BUSINESS_INVALID" });
});

test("native Worktree card preserves parent comparison and rejects undeclared hierarchy fields", () => {
  const card = nativeBusinessModuleCard("worktree", { state: "ready", data: {
    attached: true, workspace: { id: "worktree:child" }, mainBranch: "main", hierarchy
  } });
  const document = nativeBusinessEnvelope("logical:child", "test-generation", [card]);
  assert.deepEqual(document.cards[0].data.hierarchy, hierarchy);
  assert.equal(document.cards[0].data.hierarchy.comparison.kind, "parent");
  const oldPayload = structuredClone(document); delete oldPayload.cards[0].data.hierarchy;
  assert.equal(validateNativeBusinessDocument(oldPayload), oldPayload);
  const invalid = structuredClone(document); invalid.cards[0].data.hierarchy.comparison.absolutePath = "/private/host";
  assert.throws(() => validateNativeBusinessDocument(invalid), { code: "DETAIL_BUSINESS_INVALID" });
});

test("shared worktree contract carries additive code-delivery classification without granting actions",()=>{
  const classified={...hierarchy,changeState:"no_changes",integrationRequirement:null};
  const card=nativeBusinessModuleCard("worktree",{state:"ready",data:{attached:true,workspace:{id:"worktree:child"},mainBranch:"main",hierarchy:classified}});
  const document=nativeBusinessEnvelope("logical:child","classification",[card]);
  assert.equal(validateNativeBusinessDocument(document),document);
  assert.equal(document.cards[0].data.hierarchy.changeState,"no_changes");
  assert.equal(document.cards[0].data.hierarchy.actions.promoteToMain.available,false);
});

test('native detail carries the same bounded progress snapshot as the chat card',async()=>{
 const {projectCoordinationProgress}=await import('../src/application/coordinationProgressProjection.mjs');
 const progress=projectCoordinationProgress({batchId:'progress:one',parentSessionId:'logical:parent',revision:1,updatedAt:'2026-11-04T00:00:00Z',
  assignments:[{assignmentId:'one',workerSessionId:'logical:child',title:'Child',dispatchState:'completed',updatedAt:'2026-11-04T00:00:00Z'}]});
 const doc=projectNativeBusinessDocument({session:{sessionKind:'worker'},logicalSessionId:'logical:parent',
  task:{id:'logical:parent',title:'Parent',revision:1,coordinationProgress:progress}},{},'progress-generation');
 const card=doc.cards.find(card=>card.kind==='coordinationProgress');assert.deepEqual(card.data,progress);
 assert.equal(card.revision,'1');assert.equal(validateNativeBusinessDocument(doc),doc);
});

test('coordination progress accepts dispatched assignments whose child Task does not exist yet',async()=>{
 const {projectCoordinationProgress}=await import('../src/application/coordinationProgressProjection.mjs');
 // A pending dispatch has no target Task yet: both rows carry workerSessionId null. Row
 // identity must not fall back to the shared `undefined` key here, otherwise two
 // unrelated dispatches look like duplicates and the whole detail snapshot 500s.
 const progress=projectCoordinationProgress({batchId:'progress:pending',parentSessionId:'logical:parent',revision:1,
  updatedAt:'2026-11-24T00:00:00Z',assignments:[
   {assignmentId:'dispatch:one',workerSessionId:null,sessionId:null,title:'派发一',dispatchState:'queued',updatedAt:'2026-11-24T00:00:00Z'},
   {assignmentId:'dispatch:two',workerSessionId:null,sessionId:null,title:'派发二',dispatchState:'queued',updatedAt:'2026-11-24T00:00:00Z'}]});
 const doc=projectNativeBusinessDocument({session:{sessionKind:'worker'},logicalSessionId:'logical:parent',
  task:{id:'logical:parent',title:'Parent',revision:1,coordinationProgress:progress}},{},'pending-dispatch');
 const card=doc.cards.find(card=>card.kind==='coordinationProgress');
 assert.equal(card.data.items.length,2);
 assert.equal(validateNativeBusinessDocument(doc),doc);
});

test('collection cards still reject duplicate resource identities',()=>{
 const row={resource:{id:'artifact:one'},title:'A',summary:'',version:1,contentHash:'a'.repeat(64),readAvailable:false};
 const duplicate=nativeBusinessModuleCard('artifacts',{state:'ready',data:{items:[row,{...row}],hasMore:false}});
 // Validation runs inside the envelope builder as well, so the rejection may
 // surface before an explicit validate() call.
 assert.throws(()=>nativeBusinessEnvelope('logical:parent','duplicate',[duplicate]),{code:'DETAIL_BUSINESS_INVALID'});
 const missing=nativeBusinessModuleCard('artifacts',{state:'ready',data:{items:[{...row,resource:{id:''}}],hasMore:false}});
 assert.throws(()=>nativeBusinessEnvelope('logical:parent','missing',[missing]),{code:'DETAIL_BUSINESS_INVALID'});
});
