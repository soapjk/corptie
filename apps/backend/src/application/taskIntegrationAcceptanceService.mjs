import { createHash, randomBytes } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { TaskWorktreeHierarchyService } from "./taskWorktreeHierarchyService.mjs";
import { taskHierarchyError as fail } from "../store/repositories/taskHierarchyRepository.mjs";
import { gitScalarOutput } from "../utils/gitScalarOutput.mjs";

const exec = promisify(execFileCallback);
export const hierarchyDigest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export class TaskIntegrationAcceptanceService {
  constructor({store, now=()=>new Date(), execGit = async (path,args)=>(await exec("git",["-C",path,...args],{encoding:"utf8",timeout:15000,maxBuffer:1024*1024})).stdout}) {
    this.store=store; this.git=execGit; this.now=now;
    this.delivery=new TaskWorktreeHierarchyService({store,execGit});
  }
  async scalar(path,args) { return gitScalarOutput(await this.git(path,args)); }
  async required(task) { return (await this.store.workerSessionIntegrationRequired(task)); }
  async evaluateRequirement(workerSessionId) {
    const graph = await this.graph(workerSessionId, { requireIncluded: false });
    return { graph, requirement: graph.children.some(child => !["no_changes", "history_only"].includes(child.changeState)) ? "required" : "none" };
  }
  async graph(workerSessionId,{requireIncluded=false}={}) {
    const task=(await this.store.getWorkerSession(workerSessionId));
    if (!task || !(await this.required(task))) throw fail("TASK_INTEGRATION_NOT_APPLICABLE");
    const root=(await this.delivery.resolveWorkerSessionDelivery(workerSessionId,{allowAdoption:false}));
    const rows=(await this.delivery.deliveryChildren(workerSessionId));
    const path=root.inventory.canonicalPath || root.inventory.path;
    await this.delivery.assertClean(root.inventory);
    const parentHeadOid=await this.scalar(path,["rev-parse","HEAD"]);
    const parentTreeOid=await this.scalar(path,["rev-parse",`${parentHeadOid}^{tree}`]);
    const children=[];
    for (const child of rows) {
      if(child.project_id!==task.project_id || child.parent_logical_session_id!==workerSessionId) throw fail("TASK_PARENT_INVALID");
      let item;
      try { item=(await this.delivery.resolveWorkerSessionDelivery(child.id,{allowAdoption:false})); }
      catch (cause) { if(requireIncluded) throw Object.assign(fail("CHILDREN_NOT_INTEGRATED",cause.message),{diagnosis:cause.diagnosis}); children.push({workerSessionId:child.id,worktreeId:null,sourceHeadOid:null,includedInParent:false});continue; }
      if(item.binding.repository_id!==root.binding.repository_id || item.binding.worktree_id===root.binding.worktree_id) throw fail("TASK_PARENT_INVALID");
      await this.delivery.assertClean(item.inventory);
      const sourceHeadOid=await this.scalar(item.inventory.canonicalPath || item.inventory.path,["rev-parse","HEAD"]);
      const changes = await this.delivery.inspectChildDeliveryChanges(child.id,{item,headOid:sourceHeadOid});
      const includedInParent=await this.git(path,["merge-base","--is-ancestor",sourceHeadOid,parentHeadOid]).then(()=>true,cause=>{if(cause.code===1)return false;throw cause;});
      if(requireIncluded && !includedInParent) throw fail("CHILDREN_NOT_INTEGRATED");
      children.push({workerSessionId:child.id,worktreeId:item.binding.worktree_id,sourceHeadOid,includedInParent,
        taskRevision:child.revision,bindingRevision:item.binding.binding_revision,changeState:changes.changeState});
    }
    const current=(await this.store.getWorkerSession(workerSessionId));
    if(!current) throw fail("TASK_NOT_FOUND","Task not found",404);
    if(current.revision!==task.revision || current.hierarchy_revision!==task.hierarchy_revision) throw fail("INTEGRATION_ACCEPTANCE_STALE");
    const scope={taskRevision:current.revision,
      bindingRevision:root.binding.binding_revision,children:children.filter(child=>!["no_changes","history_only"].includes(child.changeState))};
    const {children:excludedChildren,...rootScope}=scope;
    return {schemaVersion:1,acceptancePolicyVersion:2,parentWorkerSessionId:workerSessionId,parentWorktreeId:root.binding.worktree_id,parentHeadOid,parentTreeOid,taskRevision:task.revision,
      hierarchyRevision:current.hierarchy_revision,bindingRevision:root.binding.binding_revision,
      scopeHash:hierarchyDigest(scope),rootScopeHash:hierarchyDigest(rootScope),children,root};
  }
  async captureSnapshot(workerSessionId,input={}, {revalidate=()=>{}}={}) {
    if(Object.keys(input).some(k=>!["requestId","expectedHierarchyRevision","expectedBindingRevision"].includes(k))
      || !/^[A-Za-z0-9:_-]{8,200}$/.test(input.requestId ?? "")
      || !Number.isSafeInteger(input.expectedHierarchyRevision) || input.expectedHierarchyRevision<1
      || !Number.isSafeInteger(input.expectedBindingRevision) || input.expectedBindingRevision<1) throw fail("INVALID_INTEGRATION_SNAPSHOT","Invalid snapshot request",400);
    await revalidate();
    const snapshotId=`integration_snapshot:${hierarchyDigest([workerSessionId,input.requestId])}`;
    const existing=await this.store.readWorkerSessionIntegrationSnapshot(snapshotId,workerSessionId);
    if(existing) {
      const value=JSON.parse(existing.payload_json);
      if (value.parentWorkerSessionId!==workerSessionId || value.bindingRevision!==input.expectedBindingRevision
        || value.hierarchyRevision!==input.expectedHierarchyRevision) throw fail("IDEMPOTENCY_CONFLICT");
      return value;
    }
    const graph=await this.graph(workerSessionId);
    if (graph.bindingRevision!==input.expectedBindingRevision || graph.hierarchyRevision!==input.expectedHierarchyRevision)
      throw fail("INTEGRATION_ACCEPTANCE_STALE");
    this.assertNoGitJob(graph.root.binding.repository_id,(await this.waitingAcceptanceJob(graph.root.binding.repository_id,workerSessionId)));
    const value={snapshotId,createdAt:new Date().toISOString()};
    await revalidate();
    return (await this.store.captureWorkerSessionIntegrationSnapshot(graph,value));
  }
  async assertRevisions(graph) { return (await this.store.assertWorkerSessionIntegrationRevisions(graph)); }  assertNoGitJob() {
    // Read-only acceptance describes its captured version, without a Git lease.
  }
  async waitingAcceptanceJob(repositoryId,workerSessionId) {
    const job=(await this.store.getLatestWorktreeIntegrationJob?.(repositoryId));
    const state=job?.details?.graphExecution;
    const step=state?.steps[state.index];
    return job?.status==="paused" && job.phase==="awaiting_integration_acceptance"
      && job.details.plan.orchestration?.version===1 && step?.kind==="acceptance"
      && step.rootWorkerSessionId===workerSessionId ? job.id : null;
  }
  async validateSnapshotForAssessment(task,input) {
    if(!(await this.required(task))) return null;
    if ((await this.evaluateRequirement(task.id)).requirement === "none" && !input.integrationSnapshotId) return null;
    if(!input.integrationSnapshotId) throw fail("INTEGRATION_ACCEPTANCE_REQUIRED");
    const record=await this.store.readWorkerSessionIntegrationSnapshot(input.integrationSnapshotId,task.id);
    if(!record) throw fail("INTEGRATION_ACCEPTANCE_REQUIRED");
    const snapshot=JSON.parse(record.payload_json);
    if (snapshot.parentWorkerSessionId!==task.id || snapshot.snapshotId!==input.integrationSnapshotId) throw fail("INTEGRATION_ACCEPTANCE_STALE");
    return snapshot;
  }
  async readStatus(workerSessionId,{receiptId=null,ownJobId=null}={}) {
    const task=(await this.store.getWorkerSession(workerSessionId));
    if(!task) throw fail("TASK_NOT_FOUND","Task not found",404);
    const currentBinding=await this.store.getWorkerSessionDeliveryBinding(workerSessionId);
    const present=value=>({schemaVersion:1,workerSessionId,currentHeadOid:null,scopeHash:null,hasUnintegratedChildren:false,
      parentTaskTitle:task.title,parentSessionId:task.legacy_session_id ?? null,hierarchyRevision:task.hierarchy_revision,
      bindingRevision:currentBinding?.binding_revision ?? null,manualAcceptance:true,...value});
    if(!(await this.required(task))) return present({state:"not_applicable",receiptId:null,testedHeadOid:null,canPromote:false,reason:null});
    let evaluation;
    try {
      evaluation = await this.evaluateRequirement(workerSessionId);
      this.assertNoGitJob(evaluation.graph.root.binding.repository_id, ownJobId ?? (await this.waitingAcceptanceJob(evaluation.graph.root.binding.repository_id,workerSessionId)));
      if (evaluation.requirement === "none") {
        const pending = evaluation.graph.children.some(child=>!child.includedInParent);
        return present({state:"not_required",receiptId:null,testedHeadOid:null,currentHeadOid:evaluation.graph.parentHeadOid,
          canPromote:true,hasUnintegratedChildren:pending,reason:pending ? "CHILDREN_NOT_INTEGRATED" : null});
      }
    } catch(cause) {
      return present({state:"blocked",receiptId:null,testedHeadOid:null,canPromote:false,reason:cause.code ?? "WORKTREE_UNAVAILABLE"});
    }
    let assessment;
    try { assessment=JSON.parse(task.acceptance_assessment_json); } catch { assessment=null; }
    const manual = (await this.readUserApproval(workerSessionId, receiptId));
    if (manual && (receiptId || assessment?.status!=="passed" || !assessment?.integrationReceiptId
      || JSON.parse(manual.evidence_json).assessmentAtApproval===(task.acceptance_assessment_json ?? null))) {
      return this.userApprovalStatus(task, manual, evaluation.graph, present);
    }
    const id=receiptId ?? assessment?.integrationReceiptId;
    const record=id && await this.store.readWorkerSessionIntegrationAcceptance(id,workerSessionId);
    if(!record || assessment?.status!=="passed" || assessment.integrationReceiptId!==id) {
      const pending=evaluation.graph.children.some(child=>!child.includedInParent);
      return present({state:"not_recorded",receiptId:null,testedHeadOid:null,canPromote:true,
        hasUnintegratedChildren:pending,reason:pending ? "CHILDREN_NOT_INTEGRATED" : "INTEGRATION_ACCEPTANCE_REQUIRED"});
    }
    const snapshot=JSON.parse(record.payload_json);
    try {
      const current=evaluation.graph;
      (await this.assertRevisions(current));
      this.assertNoGitJob(current.root.binding.repository_id,ownJobId);
      const latest=(await this.store.getWorkerSession(workerSessionId));
      if(!latest || latest.acceptance_assessment_json!==task.acceptance_assessment_json) throw fail("INTEGRATION_ACCEPTANCE_STALE");
      if(snapshot.parentWorkerSessionId!==current.parentWorkerSessionId || current.parentHeadOid!==snapshot.parentHeadOid || current.parentTreeOid!==snapshot.parentTreeOid
        || current.taskRevision!==snapshot.taskRevision || (snapshot.acceptancePolicyVersion!==2 && current.hierarchyRevision!==snapshot.hierarchyRevision)
        || current.bindingRevision!==snapshot.bindingRevision || current.rootScopeHash!==snapshot.rootScopeHash
        || assessment.taskRevision!==Number(latest.revision)) throw fail("INTEGRATION_ACCEPTANCE_STALE");
      const hasUnintegratedChildren=current.children.some(child=>!child.includedInParent);
      // A receipt continues to describe its frozen tested code. New pending
      // child work is a separate delivery blocker, not retroactive test failure.
      if(hasUnintegratedChildren) return present({state:"passed",receiptId:id,testedHeadOid:snapshot.parentHeadOid,
        currentHeadOid:current.parentHeadOid,scopeHash:current.scopeHash,hasUnintegratedChildren:true,
        canPromote:true,reason:null});
      for(const child of current.children) {
        const item=(await this.delivery.resolveWorkerSessionDelivery(child.workerSessionId,{allowAdoption:false}));
        await this.delivery.assertClean(item.inventory);
      }
      if(snapshot.parentWorkerSessionId!==current.parentWorkerSessionId || current.parentHeadOid!==snapshot.parentHeadOid || current.scopeHash!==snapshot.scopeHash) throw fail("INTEGRATION_ACCEPTANCE_STALE");
      (await this.assertRevisions(current));
      if((await this.store.getWorkerSession(workerSessionId))?.acceptance_assessment_json!==task.acceptance_assessment_json) throw fail("INTEGRATION_ACCEPTANCE_STALE");
      return present({state:"passed",approvalSource:"agent_verified",automatedVerification:"passed",receiptId:id,testedHeadOid:snapshot.parentHeadOid,testedTreeOid:snapshot.parentTreeOid,
        currentHeadOid:current.parentHeadOid,scopeHash:current.scopeHash,canPromote:true,reason:null});
    } catch(cause) { return present({state:"stale",receiptId:id,testedHeadOid:snapshot.parentHeadOid,canPromote:true,reason:cause.code ?? "INTEGRATION_ACCEPTANCE_STALE"}); }
  }

  requireUser(context) {
    if (context?.type !== "user" || typeof context.id !== "string" || !context.id) throw fail("DIRECT_USER_INTENT_REQUIRED", "A trusted user action is required.", 403);
  }
  async requireApprovalTarget(workerSessionId) {
    const task=(await this.store.getWorkerSession(workerSessionId));
    if(!task || task.archived || task.deletion_status || task.lifecycle_state==="done") throw fail("TASK_PARENT_UNAVAILABLE");
    return task;
  }
  async prepareUserApproval(workerSessionId,input={},userContext={}, {revalidate=()=>{}}={}) {
    this.requireUser(userContext);await revalidate();
    await this.requireApprovalTarget(workerSessionId);
    if((await this.evaluateRequirement(workerSessionId)).requirement==='none')throw fail("INTEGRATION_ACCEPTANCE_NOT_REQUIRED","No child code delivery requires approval.");
    const snapshot=await this.captureSnapshot(workerSessionId,input,{revalidate});
    await revalidate();
    return (await this.store.prepareWorkerSessionIntegrationApproval({now:this.now().toISOString(),snapshot},workerSessionId,input,userContext));
  }  automatedVerification(task) {
    let assessment; try { assessment=JSON.parse(task.acceptance_assessment_json); } catch { return "unknown"; }
    if(assessment?.status==="passed") return "passed";
    return assessment?.results?.some(result=>result.verdict==="failed") ? "failed" : "unknown";
  }
  async confirmUserApproval(workerSessionId,input={},userContext={}, {revalidate=()=>{}}={}) {
    this.requireUser(userContext);await revalidate();
    const result=await this.store.confirmWorkerSessionIntegrationApproval({now:this.now().toISOString()},workerSessionId,input,userContext);
    return (await this.readStatus(workerSessionId,{receiptId:result.receiptId}));
  }  async readUserApproval(workerSessionId,receiptId=null) { return (await this.store.readWorkerSessionIntegrationUserApproval(workerSessionId,receiptId)); }  userApprovalStatus(task,row,current,present) {
    const snapshot=JSON.parse(row.payload_json), evidence=JSON.parse(row.evidence_json);
    const pending=current.children.some(child=>!child.includedInParent);
    const stale=current.parentWorkerSessionId!==snapshot.parentWorkerSessionId || current.parentHeadOid!==snapshot.parentHeadOid || current.parentTreeOid!==snapshot.parentTreeOid
      || current.scopeHash!==snapshot.scopeHash || (task.acceptance_assessment_json ?? null)!==evidence.assessmentAtApproval;
    return present({state:stale ? "stale" : "passed",approvalSource:"manual_user",automatedVerification:evidence.automatedVerification,
      receiptId:row.receipt_id,acceptedHeadOid:snapshot.parentHeadOid,testedHeadOid:null,currentHeadOid:current.parentHeadOid,
      hasUnintegratedChildren:pending,canPromote:true,reason:stale ? "INTEGRATION_ACCEPTANCE_STALE" : pending ? "CHILDREN_NOT_INTEGRATED" : null});
  }
}
