import { ordinaryWorker, workerIncludingDeleted } from "./coordinationWorkerSession.mjs";
import { matchesReviewedResult } from "./storedDispatchRequest.mjs";
import { acceptsChildDeliveryEvent } from "../domain/coordinationEventInterests.mjs";
import { isDescendant } from "../domain/sessionAuthorization.mjs";
import { cleanupSessionBlocker } from "./taskWorktreeInspectionDomain.mjs";
import { integrationOccupiesWorktree } from "../domain/worktreeIntegrationOccupancy.mjs";
import { matchesDeliveryJob, waitingForConflictRepair, waitingForDeliveryResource } from "../domain/childDeliveryJob.mjs";
import { parkCoordinationEffect } from "./coordinationWaits.mjs";
import { unresolvedMergeTarget } from "../application/worktreeExecutionBarrier.mjs";
import { readWorkerSessionActiveStartup } from "./projectWorkspaceDataQueries.mjs";
import { unboundStartupId } from "./unboundStartupCleanup.mjs";
import { isUnstartedChild, unstartedChildFailure, skippedReclamation } from "./unstartedChildCreation.mjs";
import { isSelfDelivery, isSessionDelivery } from "../domain/childDeliveryActor.mjs";
import {isMainThread} from 'node:worker_threads';
import { DELIVERY_RECEIPT_MISSING, missingDeliveryReceipt } from "../domain/childDeliveryReceipt.mjs";
import { ChildTaskDeliveryRepository } from './repositories/childTaskDeliveryRepository.mjs';
import { canRetryReclamation } from "./childRework.mjs";
import {assertChildDeliveryAuthority,presentChildDelivery} from './childTaskDeliveryDomainCommands.mjs';
import {coordinationEffectHandlers,wakeChildDelivery,resetDeliveryWake,releaseCompletedChildWaits} from './coordinationEffects.mjs';
import {coordinationDelegation} from '../domain/coordinationDelegation.mjs';
import {createTaskWorktreeDatabaseDomain} from './taskWorktreeDomain.mjs';
import {sessionHasActiveRun} from '../utils/sessionPresentation.mjs';
import {assertChildAutomationAllowed,manualChildHold,MANUAL_CHILD_STOP} from '../application/manualChildStop.mjs';
const COMMIT_WAIT = "REPOSITORY_COMMIT_IN_PROGRESS";
const deliveryWaits = new Set([COMMIT_WAIT, "REPOSITORY_BUSY", "TASK_HIERARCHY_BUSY", MANUAL_CHILD_STOP]);

export class ChildTaskDeliveryDatabaseService {
  constructor({store,onEvent=()=>{},effect}) {
    if(isMainThread)throw new Error('Child delivery decisions require the central database Worker.');
    Object.assign(this,{store,onEvent,effect});this.repository=new ChildTaskDeliveryRepository(store);this.hierarchy=createTaskWorktreeDatabaseDomain(store);
    this.jobs={get:id=>{const row=store.getWorktreeIntegrationJob(id);return row?{...row,...row.details}:null;}};
    this.deletionService={getOperation:id=>store.getWorkerSessionDeletionOperation(id)};
    this.gitWorkspaces={};
  }
  integrationOwners(repositoryId,worktreeId){return this.store.listWorktreeIntegrationJobsForWorktree(repositoryId,worktreeId);}
  getOperation(id){return this.repository.getOperation(id);}
  interruptedDelivery(operationId) {
    return this.store.selectOne("SELECT last_error FROM child_delivery_interruptions WHERE operation_id=? LIMIT 1",[operationId]);
  }
  singleCleanup(operation) {
    return operation.phase === "cleanup" && operation.progress.retryGeneration > 0 && Boolean(this.store.selectOne(
      "SELECT 1 FROM session_cleanup_items WHERE operation_id=? AND intent='single' AND completed_at IS NULL",
      [operation.operationId]));
  }
  claimOperation(operation, claim = null){const current=this.repository.getOperation(operation.operationId);if(current && this.interruptedDelivery(operation.operationId))throw Object.assign(failure(DELIVERY_RECEIPT_MISSING,current.errorMessage || missingDeliveryReceipt(current)),{outcome:'unknown'});if (!current || ['completed','superseded','blocked'].includes(current.state)) return current;if (claim && current.state === "waiting" && current.errorCode === "SESSION_BUSY" && this.cleanupBlocker(current)) {
      return this.park(current, {}, {condition:"session_idle"}, claim);
    }
    if (current.progress.purpose === "deliver_only") return this.repository.claimOperation(current);
    const children = this.store.selectAll(`SELECT t.logical_session_id AS id,r.completed_at FROM logical_sessions t
      LEFT JOIN child_reclamation_receipts r ON r.worker_session_id=t.logical_session_id
      WHERE t.parent_logical_session_id=? AND ${ordinaryWorker()} AND NOT (${unstartedChildFailure}) AND (t.deletion_status IS NOT 'deleted' OR (r.worker_session_id IS NOT NULL AND r.completed_at IS NULL))`,[current.workerSessionId]);
    if (children.length) {
      if (this.singleCleanup(current)) return this.advance(current, {
        state:"blocked",errorCode:"RELATED_SESSIONS",errorMessage:"子任务范围已变化，已保留会话。"
      });
      return this.store.runInTransaction(() => {
        const running = this.repository.claimOperation(current);
        this.assertAuthority(running.operationId);
        for (const child of children) {
          this.admitReclamation({workerSessionId:child.id,parentId:running.workerSessionId,actor:running.actor});
        }
        const progress = {...running.progress,codeDelivered:false,artifactsDelivered:false};
        delete progress.gitJobId;
        delete progress.deliveredGit;
        return this.recordWait(running,{phase:"code",progress,errorCode:"CHILD_DELIVERY_WAITING_DESCENDANTS",
          errorMessage:"等待下级任务完成交付与清理。"}, {condition:"child_reclaimed",workerSessionId:children[0].id},claim);
      });
    }
    return this.repository.claimOperation(current);
  }
  prepareStartupCleanup(id) {
    const {operation,reclaim,skip}=this.refreshScope(id);
    if (!reclaim || skip || operation.progress.gitJobId || operation.snapshot.git) return operation;
    if (operation.progress.preserveStartup && this.store.getWorkerSessionDeliveryBinding(operation.workerSessionId)) {
      const progress={...operation.progress};
      delete progress.preserveStartup;
      return this.advance(operation,{phase:"code",progress});
    }
    return this.retainUnboundStartup(operation);
  }
  wake(operationId){
    const op=this.repository.getOperation(operationId);if(!op||['completed','blocked','superseded'].includes(op.state))return null;
    const receipt = this.interruptedDelivery(operationId);
    if (receipt && this.resumeInterruptedCode(op)) return;
    if(receipt){
      this.advance(op,{state:"blocked",errorCode:DELIVERY_RECEIPT_MISSING,
        errorMessage:missingDeliveryReceipt(op, receipt.last_error === "COORDINATION_EFFECT_OUTCOME_UNKNOWN"
          ? "宿主恢复时发现该作业已有执行记录，尚无完成回执" : receipt.last_error)});
      return null;
    }
    if (op.state === "waiting" && op.errorCode === "CHILD_DELIVERY_WAITING_DESCENDANTS") {
      // A completion notification can predate recovery. The durable receipt
      // is authoritative; removing the subscription wakes the original slot.
      this.store.db.run(`DELETE FROM coordination_waits
        WHERE owner=? AND condition='child_reclaimed' AND EXISTS (
          SELECT 1 FROM child_reclamation_receipts r
          WHERE r.worker_session_id=coordination_waits.subject AND r.completed_at IS NOT NULL
        )`, [operationId]);
    }
    return wakeChildDelivery(this.store,operationId);
  }
  resumeInterruptedCode(operation) {
    const git = operation.snapshot.git;
    if (operation.phase !== "code" || !git?.headOid || !git.parentWorktreeId || !operation.progress.gitJobId) return false;
    this.store.runInTransaction(() => {
      // Keep the old error for audit. Retire only the scheduling attempt.
      // The resumed code phase must establish Git ancestry or inspect the job.
      this.store.db.run(`UPDATE event_outbox SET status='published',payload_json=json_set(payload_json,'$.phase','completed','$.reconciledWake',1)
        WHERE outbox_id IN (SELECT effect_id FROM child_delivery_interruptions WHERE operation_id=?)`,[operation.operationId]);
      this.advance(operation,{state:"queued",errorCode:null,errorMessage:null});
      wakeChildDelivery(this.store,operation.operationId);
    });
    return true;
  }
  parentAllowsChildCleanup(parent,child) {
    if (!parent || parent.archived) return false;
    return !parent.deletion_status || (parent.deletion_status === "delete_failed" &&
      Boolean(unboundStartupId(this.store,child)));
  }
  reclamationApproval(workerSessionId, dispatchId) {
    if (dispatchId) return dispatchId;
    const last = this.store.selectOne(`SELECT operation_id FROM child_session_delivery_operations
      WHERE child_worker_session_id=? AND state='superseded' AND json_extract(progress_json,'$.withdrawal') IS NOT NULL
      ORDER BY rowid DESC LIMIT 1`, [workerSessionId]);
    return "native-reclamation:" + workerSessionId + (last ? ":after:" + last.operation_id : "");
  }
  admitReclamation({workerSessionId,parentId,actor,dispatchId=null}) {
    const child = workerIncludingDeleted(this.store, workerSessionId);
    const parent = this.store.getWorkerSession(parentId);
    if (!parent || !child || child.parent_logical_session_id !== parent.id || child.project_id !== parent.project_id)
      throw failure('TASK_PARENT_OUTSIDE_SCOPE','回收目标已离开父任务。');
    if (!this.parentAllowsChildCleanup(parent,child))
      throw failure('CHILD_DELIVERY_SCOPE_INVALID',parent.archived ? '父任务已归档。' : '父任务处于删除流程，当前子任务仍需核对资源。');
    const existing = this.store.selectOne('SELECT * FROM child_reclamation_receipts WHERE worker_session_id=?',[child.id]);
    if (existing) {
      if(child.deletion_status==='deleted' && !existing.completed_at){
        const effect=this.reclaimChild(child.id);
        if(effect?.phase==='rejected')coordinationEffectHandlers.retryRejectedCoordinationEffect(this.store,effect.effectId);
      }
      if (!existing.completed_at && (actor.type==='user' || dispatchId) && existing.dispatch_id) {
        const original=this.store.selectOne("SELECT request_json FROM session_coordination_dispatches WHERE dispatch_id=?",[existing.dispatch_id]);
        if(original && JSON.parse(original.request_json).action!=='request_reclamation' && existing.dispatch_id!==dispatchId){
          this.store.db.run('UPDATE child_reclamation_receipts SET dispatch_id=?,session_id=?,native_user_id=? WHERE worker_session_id=?',
            [dispatchId,dispatchId?actor.id:null,dispatchId?null:actor.id,child.id]);
          const op=this.getOperation(existing.operation_id);
          if(op?.state==='blocked' && op.errorCode!==DELIVERY_RECEIPT_MISSING && !this.interruptedDelivery(op.operationId))this.retry(op.operationId);
        }
      }
      const paused = existing.operation_id && this.getOperation(existing.operation_id);
      if ((dispatchId || actor.type === 'user') && canRetryReclamation(this.store,paused)) this.retry(paused.operationId);
      if (paused?.state === 'waiting' && (dispatchId || actor.type === 'user')) this.wake(paused.operationId);
      return this.store.selectOne('SELECT * FROM child_reclamation_receipts WHERE worker_session_id=?',[child.id]);
    }
    if (child.creation_state==="failed" && isUnstartedChild(this.store,child.id,dispatchId))
      return {skipped:true,operation_id:null,...skippedReclamation};
    const prior = this.store.selectOne(`SELECT operation_id FROM child_session_delivery_operations
      WHERE child_worker_session_id=? AND state<>'superseded' ORDER BY created_at DESC,rowid DESC LIMIT 1`,[child.id]);
    let op = prior && this.getOperation(prior.operation_id);
    if (op?.progress.purpose === "deliver_only" && op.state === "completed") op = null;
    if (!op && child.deletion_status !== 'deleted') {
      // The driver captures and validates the live inputs before any Git or Artifact mutation.
      op = this.repository.createFromApproval({operationId:this.reclamationApproval(workerSessionId,dispatchId)},{
        version:2,workerSessionId:child.id,parentWorkerSessionId:parent.id,projectId:child.project_id,title:child.title,
        taskRevision:child.revision,sessionIds:[],git:null,artifacts:[]
      },actor);
    }
    if (op?.state === "superseded") throw failure("CHILD_REQUEST_SUPERSEDED","旧回收请求已失效。");
    this.store.db.run(`INSERT INTO child_reclamation_receipts(worker_session_id,parent_worker_session_id,session_id,native_user_id,dispatch_id,operation_id,phase)
      VALUES(?,?,?,?,?,?,?)`,[child.id,parent.id,isSessionDelivery(actor) ? actor.id : null,actor.type === "user" ? actor.id : null,dispatchId,op?.operationId ?? null,
      child.deletion_status==='deleted'?'purge':'delivery']);
    if (child.deletion_status==='deleted') this.reclaimChild(child.id);
    else if (op.state==='blocked' && op.errorCode!==DELIVERY_RECEIPT_MISSING && !this.interruptedDelivery(op.operationId)) this.retry(op.operationId);
    else this.wake(op.operationId);
    return this.store.selectOne('SELECT * FROM child_reclamation_receipts WHERE worker_session_id=?',[child.id]);
  }
  requestShadowDelivery(workerSessionId){
    const host = this.store.selectOne('SELECT operation_id FROM child_reclamation_receipts WHERE worker_session_id=?',[workerSessionId]);
    if (host) return host.operation_id && this.getOperation(host.operation_id);
    const review=this.store.selectOne('SELECT * FROM coordination_shadow_reclamation WHERE worker_session_id=?',[workerSessionId]);
    const existing=review&&this.store.selectOne('SELECT operation_id FROM child_session_delivery_operations WHERE approval_operation_id=?',[`${review.report_id}:${workerSessionId}`]);
    if(existing){this.prepareShadow(workerSessionId);return this.repository.getOperation(existing.operation_id);}
    const intent=this.effect('shadow.deliver_child',{workerSessionId},{workerSessionId,reportId:review?.report_id??null});
    return intent.phase==='rejected'?coordinationEffectHandlers.retryRejectedCoordinationEffect(this.store,intent.effectId):intent;
  }
  reclaimChild(workerSessionId){return this.effect('child.reclaim',{workerSessionId},{workerSessionId});}
  scheduleCleanupRetry(){/* Failed external deletion requires its original owner receipt; never blind timer replay. */}
  onShadowBlocked(operation,signal=null) {
    const input={operationId:operation.operationId,updatedAt:operation.updatedAt};
    return this.effect("child.shadow_blocked",input,signal ? {...input,signal} : input);
  }
  repairChanged(parentId,workerSessionId,dispatchId,signal) {
    // Reuse the original delivery's subscription. The repair is useful before
    // its own merge can acquire the same target.
    const rows=this.store.selectAll(`SELECT o.operation_id FROM child_session_delivery_operations o
      JOIN session_coordination_dispatches d ON d.dispatch_id=json_extract(o.progress_json,'$.conflictRepair.dispatchId')
      WHERE o.parent_worker_session_id=? AND o.state='waiting' AND o.error_code='CHILD_DELIVERY_CONFLICT_BLOCKED'
        AND (d.dispatch_id=? OR d.target_worker_session_id=?)`,[parentId,dispatchId,workerSessionId]);
    for (const row of rows) this.onShadowBlocked(this.getOperation(row.operation_id),{dispatchId,signal});
  }
  prepareCapture(workerSessionId){
    const task=this.store.getWorkerSession(workerSessionId),parent=task?.parent_logical_session_id&&this.store.getWorkerSession(task.parent_logical_session_id);
    if(!task||!parent||parent.project_id!==task.project_id||!this.parentAllowsChildCleanup(parent,task)||task.archived||task.deletion_status)throw failure('CHILD_DELIVERY_SCOPE_INVALID','子任务或父任务已不可用。');
    // Artifact ownership uses the runtime projection. A reserved worker has no bound files yet.
    const sessionIds=task.legacy_session_id ? [task.legacy_session_id] : [];
    const binding=this.store.getWorkerSessionDeliveryBinding(workerSessionId),parentBinding=this.store.getWorkerSessionDeliveryBinding(parent.id);
    let failedStartup=null;
    if(!binding && task.creation_state==='failed' && !sessionIds.length){
      const startups=this.store.selectAll('SELECT startup_operation_id,state,worktree_id,error_code FROM project_session_startup_operations WHERE worker_session_id=?',[workerSessionId]);
      const claims=this.store.selectAll(`SELECT a.startup_operation_id,json_extract(a.details_json,'$.allocationIntentVersion') AS format
        FROM project_session_startup_audit a JOIN project_session_startup_operations s USING(startup_operation_id)
        WHERE s.worker_session_id=? AND a.event='startup.effect_claimed' AND json_extract(a.details_json,'$.phase')='prepare_worktree'`,[workerSessionId]);
      const intents=this.store.selectAll(`SELECT i.* FROM child_startup_worktree_intents i
        JOIN project_session_startup_operations s ON s.startup_operation_id=i.startup_id WHERE s.worker_session_id=?`,[workerSessionId]);
      failedStartup={startups,claims,intents,unboundStartupId:unboundStartupId(this.store,task)};
    }
    return {task,parent,sessionIds,binding,parentBinding,failedStartup,tree:binding&&this.store.getGitWorktree(binding.worktree_id),workspace:this.store.getWorkerSessionWorkspaceContext(task)};
  }
  artifactVersions(ids){return this.store.listArtifactVersionsByArtifactIds(ids);}
  prepareShadow(workerSessionId){
    const host=this.store.selectOne('SELECT operation_id FROM child_reclamation_receipts WHERE worker_session_id=?',[workerSessionId]);
    if(host) return {existing:this.getOperation(host.operation_id) ?? {workerSessionId,state:'completed'}};
    const review=this.store.selectOne('SELECT * FROM coordination_shadow_reclamation WHERE worker_session_id=?',[workerSessionId]);
    if(!review||review.phase!=='delivery')throw failure('SHADOW_REVIEW_REQUIRED','缺少影子会话的技术验收记录。');
    const delegation=coordinationDelegation(this.store,review.shadow_session_id,{summaryCapability:'deliver_children'}),task=this.store.getWorkerSession(workerSessionId);
    if(delegation?.kind!=='summary-shadow'||delegation.mainSessionId!==review.main_session_id||!isDescendant(this.store,this.store.getWorkerSession(delegation.workerSessionId),task))
      throw failure('SHADOW_REVIEW_CHANGED','验收会话的授权或绑定已变化。');
    const existing=this.store.selectOne('SELECT operation_id FROM child_session_delivery_operations WHERE approval_operation_id=?',[`${review.report_id}:${workerSessionId}`]);
    if(existing){
      const op=this.repository.getOperation(existing.operation_id);
      if(op.state==='blocked' && this.reviewMatchesLatestDispatch(review)
        && (op.errorCode==='SHADOW_REVIEW_CHANGED' || (op.phase==='code' && ["CHILD_DELIVERY_GIT_PAUSED","UNTRACKED_MERGE_DECISION_REQUIRED"].includes(op.errorCode)))) this.retry(op.operationId);
      else this.wake(op.operationId);
      return {existing:this.repository.getOperation(op.operationId)};
    }
    return {review};
  }
  commitShadow(workerSessionId,expected,snapshot){
    const prepared=this.prepareShadow(workerSessionId);if(prepared.existing)return prepared.existing;
    const review=prepared.review;
    if(review.report_id!==expected.report_id||review.updated_at!==expected.updated_at||!this.reviewMatchesLatestDispatch(review))throw failure('SHADOW_REVIEW_CHANGED','影子验收依据已变化。');
    this.store.db.run('UPDATE coordination_shadow_reclamation SET last_error=NULL WHERE worker_session_id=?',[workerSessionId]);
    const operation=this.repository.createFromApproval({operationId:`${review.report_id}:${workerSessionId}`},snapshot,{type:'shadow_session',id:review.shadow_session_id});
    if (operation.snapshot.git?.headOid)
      this.repairChanged(operation.parentWorkerSessionId,workerSessionId,null,[operation.operationId,operation.snapshot.git.headOid]);
    this.wake(operation.operationId);return operation;
  }
  preparationFailed(workerSessionId,error){
    const reason=['GIT_ARTIFACT_POLICY_REJECTED','CHILD_ARTIFACT_DELIVERABLE_MISSING','CHILD_ARTIFACT_VERSION_UNAVAILABLE'].includes(error.code)?`${error.code} · ${error.message}`:error.waitingForDirectCommit?COMMIT_WAIT:error.code??error.message;
    this.store.db.run("UPDATE coordination_shadow_reclamation SET last_error=?,updated_at=? WHERE worker_session_id=? AND phase='delivery'",[String(reason).slice(0,1000),new Date().toISOString(),workerSessionId]);this.store.scheduleSave();this.onEvent('WorkerSessionChanged',{action:'child-delivery-preparation',entity:this.store.getWorkerSession(workerSessionId)});
  }
  refreshInputs(operation,current){
    operation=this.assertAuthority(operation.operationId);
    const parent=this.store.getWorkerSession(operation.parentWorkerSessionId);
    const progress={...operation.progress},moved=new Map((progress.artifacts??[]).map(item=>[item.artifactId,item]));
    for(const pin of current.version === 3 ? [] : operation.snapshot.artifacts){
      const artifact=this.store.getArtifact(pin.artifactId);
      if(!parent?.legacy_session_id || artifact?.boundSessionId!==parent.legacy_session_id)continue;
      if(!moved.has(pin.artifactId)){
        const receipt=this.store.records.childArtifactSelection.transferReceipt(operation,artifact);
        if(!receipt)continue;
        moved.set(pin.artifactId,{artifactId:pin.artifactId,resourceVersion:receipt.resourceVersion});
      }
      const index=current.artifacts.findIndex(item=>item.artifactId===pin.artifactId);if(index>=0)current.artifacts[index]=pin;else current.artifacts.push(pin);
    }
    if(current.version>=2)current.artifacts.sort((a,b)=>a.artifactId.localeCompare(b.artifactId));
    progress.artifacts=[...moved.values()].filter(item=>current.artifacts.some(pin=>pin.artifactId===item.artifactId));
    const gitChanged=JSON.stringify(current.git)!==JSON.stringify(operation.snapshot.git),artifactsChanged=JSON.stringify(current.artifacts)!==JSON.stringify(operation.snapshot.artifacts);
    if(!operation.snapshot.git && !current.git && operation.phase==='code')progress.codeDelivered=true;
    if(gitChanged)progress.codeDelivered=false;if(artifactsChanged)progress.artifactsDelivered=false;
    if(JSON.stringify(current)===JSON.stringify(operation.snapshot)&&JSON.stringify(progress)===JSON.stringify(operation.progress))return operation;
    return this.advance(operation,{snapshot:current,progress,phase:gitChanged?'code':artifactsChanged?'artifacts':operation.phase});
  }
  retainUnboundStartup(operation, expectedStartupId = null, userId = null) {
    const task = this.store.getWorkerSession(operation.workerSessionId);
    const startupId = unboundStartupId(this.store,task);
    if (expectedStartupId && startupId !== expectedStartupId)
      throw failure("STARTUP_CLEANUP_SCOPE_CHANGED","启动记录或任务绑定已改变，请重新核对。");
    if (!startupId || operation.progress.preserveStartup) return operation;
    return this.advance(operation,{progress:{...operation.progress,preserveStartup:{
      startupId,...(userId ? {userId} : {reason:"verified_no_bound_resource"})
    }}});
  }
  refreshScope(id){
    const operation=this.assertAuthority(id),task=this.store.getWorkerSession(operation.workerSessionId),parent=this.store.getWorkerSession(operation.parentWorkerSessionId);
    const deletion=operation.progress.previousDeletionOperationId&&this.deletionService.getOperation(operation.progress.previousDeletionOperationId);
    return {operation,singleCleanup:this.singleCleanup(operation),
      reclaim:operation.progress.purpose !== "deliver_only" && (operation.actor.type==="shadow_session" || Boolean(this.store.selectOne(
        "SELECT 1 FROM child_reclamation_receipts WHERE worker_session_id=? AND operation_id=?",[operation.workerSessionId,id]))),
      skip:Boolean(task.deletion_status&&operation.progress.previousDeletionOperationId||task.deletion_status==='deleting'||task.deletion_worktree_removed_at||operation.progress.deletionOperationId||deletion?.result?.cleanup?.worktreeRemoved)};
  }
  assertAuthority(id){return assertChildDeliveryAuthority(this.store,id);}
  hold(workerSessionId){return manualChildHold(this.store,workerSessionId);}
  automationAllowed(workerSessionId){assertChildAutomationAllowed(this.store,workerSessionId);return true;}
  assertChildIdle(workerSessionId, {includeQueued = true, deferChildInstructions = false} = {}) {
    const owner = deferChildInstructions && this.store.getLogicalSession(deferChildInstructions)?.legacySessionId;
    for(const session of this.store.listSessionsByWorkerSession(workerSessionId)) {
      const options = {includeQueued, deferChildInstructions:owner===session.id, includeCount:false};
      if(sessionHasActiveRun(session) || this.store.getSessionRuntimeBlocker?.(session.id,options)) {
        throw failure("TASK_HIERARCHY_BUSY","子会话尚未结束；结束后会自动继续交付。");
      }
    }
  }
  assertDeliveryIdle(operation) {
    const job = operation.phase === "code" && operation.progress.gitJobId
      ? this.jobs.get(operation.progress.gitJobId) : null;
    // A queued message can be waiting on this very Git job. It still blocks
    // Artifact transfer and cleanup once the original merge has finished.
    this.assertChildIdle(operation.workerSessionId, {includeQueued: isSelfDelivery(operation) || !waitingForDeliveryResource(job, operation.snapshot.git),
      deferChildInstructions: isSelfDelivery(operation) && operation.actor.id});
  }
  resumeChangedSource(operation, deletionId) {
    return this.store.runInTransaction(() => {
      const current = this.assertAuthority(operation.operationId);
      const deletion = this.deletionService.getOperation(deletionId);
      const task = this.store.getWorkerSession(current.workerSessionId);
      if (current.snapshot.version !== 3 || current.revision !== operation.revision || current.phase !== "cleanup"
          || current.progress.deletionOperationId !== deletionId || deletion?.workerSessionId !== current.workerSessionId
          || deletion.input.actor?.type !== "child_delivery" || deletion.input.actor.id !== current.operationId
          || deletion.state !== "failed" || deletion.errorCode !== "CHILD_DELIVERY_NEW_CHANGES"
          || task?.deletion_status !== "delete_failed" || task.deletion_worktree_removed_at || deletion.result?.cleanup?.worktreeRemoved) {
        throw failure("CHILD_DELIVERY_CHANGED", "子树状态已改变，无法从本次清理回执恢复合入。");
      }
      if (this.singleCleanup(current)) throw failure("CHILD_DELIVERY_NEW_CHANGES","工作区有新改动，已保留会话。");
      this.store.updateWorkerSessionDeletionOperation(deletionId, {retryable:false});
      this.store.markWorkerSessionDeletion(task.id, null);
      this.store.db.run("DELETE FROM worktree_cleanup_claims WHERE operation_id=?", [current.operationId]);
      const progress = {...current.progress, codeDelivered:false, cleanupAttempt:(current.progress.cleanupAttempt ?? 0)+1};
      delete progress.deletionOperationId;
      delete progress.gitJobId;
      const next = this.advance(current,{state:"queued",phase:"code",progress,errorCode:null,errorMessage:null});
      this.wake(next.operationId);
      return next;
    });
  }
  claimCleanupResource(operation) {
    return this.store.runInTransaction(() => {
      const current = assertChildDeliveryAuthority(this.store,operation.operationId,{requiredPhase:"cleanup"});
      if (current.revision !== operation.revision) throw failure("CHILD_DELIVERY_CHANGED","清理作业已变化。");
      const git = current.snapshot.git;
      if (this.integrationOwners(git.repositoryId,git.worktreeId).some(job => integrationOccupiesWorktree(job,git.worktreeId))) return false;
      this.store.db.run("INSERT OR IGNORE INTO worktree_cleanup_claims(repository_id,worktree_id,operation_id) VALUES(?,?,?)",
        [git.repositoryId,git.worktreeId,current.operationId]);
      const owner = this.store.selectOne("SELECT operation_id FROM worktree_cleanup_claims WHERE repository_id=? AND worktree_id=?",
        [git.repositoryId,git.worktreeId]);
      if (owner.operation_id !== current.operationId) throw failure("WORKTREE_CLEANUP_CLAIM_CONFLICT",`工作树已由清理作业 ${owner.operation_id} 登记。`);
      return true;
    });
  }
  park(operation, patch, wait, claim = null) {
    return this.store.runInTransaction(() => this.recordWait(operation,patch,wait,claim));
  }
  recordWait(operation,patch,wait,claim) {
    const next = this.advance(operation, {...patch, state:"waiting"});
    if (next.state !== "waiting") return next;
    const git = next.snapshot.git;
    let subject;
    if (wait.condition === "child_reclaimed") {
      const receipt = this.store.selectOne("SELECT completed_at FROM child_reclamation_receipts WHERE worker_session_id=?", [wait.workerSessionId]);
      if (!receipt?.completed_at) subject = wait.workerSessionId;
    } else if (wait.condition === "session_idle") {
      const blocked = this.cleanupBlocker(next);
      subject = blocked?.id;
      if (blocked) wait = {...wait, resource: blocked.reason};
    } else if (wait.condition === "startup_change") {
      subject = readWorkerSessionActiveStartup(this.store,next.workerSessionId)?.startup_operation_id;
    } else if (wait.condition === "retry_after") {
      // The ready query uses an absolute UTC deadline, including after restart.
    } else if (wait.condition === "job_change") {
      const job = this.store.getWorktreeIntegrationJob(wait.jobId);
      if (job && job.status === wait.status && job.phase === wait.phase && job.updatedAt === wait.updatedAt)
        subject = job.id;
    } else if (["worktree_free","merge_target"].includes(wait.condition) && git) {
      const owners = this.integrationOwners(git.repositoryId, wait.resource);
      const owner = wait.condition === "merge_target"
        ? owners.find(job => job.id !== next.progress.gitJobId && unresolvedMergeTarget(job) === wait.resource)
        : owners.find(job => integrationOccupiesWorktree(job,wait.resource));
      subject = owner?.id;
    } else throw failure("CHILD_DELIVERY_WAIT_INVALID","无效的交付等待条件。");
    const input = {operationId:next.operationId};
    const slot = wakeChildDelivery(this.store,next.operationId);
    if (claim && (claim.effectId !== slot.effectId || claim.claimId !== slot.claimId || slot.phase !== "executing"))
      throw failure("CHILD_DELIVERY_CLAIM_CHANGED","等待条件与执行凭据不匹配。");
    if (slot.phase === "executing" && !claim) return next;
    this.store.db.run("DELETE FROM coordination_waits WHERE effect_id=?",[slot.effectId]);
    resetDeliveryWake(this.store,slot.effectId);
    parkCoordinationEffect(this.store, {kind:"child.delivery",input,identity:input,owner:next.operationId,
      condition:subject && wait.condition, subject, resource:wait.resource, readyAt:wait.readyAt});
    if (subject && wait.condition === "job_change" && subject === next.progress.gitJobId && waitingForConflictRepair(next)) {
      this.onShadowBlocked(next);
    }
    return next;
  }
  advance(operation,patch) {
    const current = this.repository.getOperation(operation.operationId);
    if (current?.state === "superseded" || current?.state === "completed") return current;
    if(Object.keys(patch).some(key=>!['state','phase','snapshot','progress','errorCode','errorMessage'].includes(key)))throw failure('CHILD_DELIVERY_PATCH_INVALID','Invalid delivery transition.');
    if(!['blocked','waiting'].includes(patch.state)&&['running','waiting'].includes(current?.state))this.assertAuthority(operation.operationId);
    const next=this.repository.advanceOperation(operation,patch);
    if (next.state === "blocked" || next.state === "superseded") {
      // Seal this request's result and let a later explicit request retry the same operation.
      this.store.db.run(`UPDATE session_cleanup_items SET reason=?,completed_at=?,operation_id=NULL
        WHERE operation_id=? AND completed_at IS NULL`,[next.errorCode ?? "CHILD_DELIVERY_CHANGED",next.updatedAt,next.operationId]);
    }
    if (next.snapshot.git?.headOid!==current.snapshot.git?.headOid || next.state==="superseded")
      this.repairChanged(next.parentWorkerSessionId,next.workerSessionId,null,[next.operationId,next.revision,next.state]);
    let reclaimPending = false;
    if (next.state === "completed" && next.progress.purpose === "deliver_only") {
      const request = this.store.selectOne("SELECT * FROM child_reclamation_receipts WHERE operation_id=? AND completed_at IS NULL",[next.operationId]);
      if (request) {
        reclaimPending = true;
        const actor = request.native_user_id ? {type:"user",id:request.native_user_id} : {type:"parent_session",id:request.session_id};
        const reclaim = this.repository.createFromApproval({operationId:this.reclamationApproval(next.workerSessionId,request.dispatch_id)},next.snapshot,actor);
        this.store.db.run("UPDATE child_reclamation_receipts SET operation_id=? WHERE operation_id=?",[reclaim.operationId,next.operationId]);
        this.wake(reclaim.operationId);
      }
    } else if(next.state==='completed'){
      this.store.db.run("UPDATE child_reclamation_receipts SET phase='purge' WHERE worker_session_id=? AND completed_at IS NULL",[next.workerSessionId]);
      if(this.store.db.getRowsModified() || next.actor?.type==='shadow_session') this.reclaimChild(next.workerSessionId);
    }
    if (next.state === "completed") this.onDelivered?.(next,reclaimPending);
    this.onEvent("WorkerSessionChanged",{action:"child-delivery-state",entity:this.store.getWorkerSession(operation.workerSessionId)
      ?? {id:operation.workerSessionId,parentWorkerSessionId:operation.parentWorkerSessionId,projectId:operation.projectId},delivery:this.present(next)});
    return next;
  }
  reviewMatchesLatestDispatch(review) {
    return matchesReviewedResult(this.store,review);
  }
  authorizesCleanup(workerSessionId,id) {
    try { const op=this.assertAuthority(id); return op.workerSessionId===workerSessionId && op.phase==="cleanup"; } catch { return false; }
  }
  retry(id, {recoverArtifactCleanup = false} = {}) {
    let operation=this.repository.getOperation(id);
    if(!operation) throw failure("CHILD_DELIVERY_NOT_FOUND","收尾记录不存在。");
    if(operation.state==="completed") return this.present(operation);
    if(operation.state==="superseded") throw failure("CHILD_DELIVERY_APPROVAL_INVALID","此版本已被新的验收取代。");
    if (operation.errorCode===DELIVERY_RECEIPT_MISSING || this.interruptedDelivery(id)) {
      if (this.resumeInterruptedCode(operation)) return this.present(this.getOperation(id));
      throw failure(DELIVERY_RECEIPT_MISSING,operation.errorMessage || missingDeliveryReceipt(operation));
    }
    if(!['blocked','waiting'].includes(operation.state))throw failure('CHILD_DELIVERY_ALREADY_ACTIVE',`交付作业 ${id} 当前状态为 ${operation.state}，请查看原作业进度。`);
    const progress={...operation.progress,retryGeneration:(operation.progress.retryGeneration??0)+1};
    if (operation.errorCode === "CHILD_DELIVERY_GIT_STOPPED") delete progress.gitJobId;
    if (recoverArtifactCleanup) progress.artifactCleanupRecoveryAttempted = true;
    operation=this.advance(operation,{state:"queued",progress,errorCode:null,errorMessage:null});
    void this.wake(id); return this.present(operation);
  }
  onRepositoryCommitReleased(repositoryId, reviewedWorktreeId = null) {
    this.onCommitReleased?.(repositoryId,reviewedWorktreeId);
    if (reviewedWorktreeId) this.onRuntimeEvent("GitWorktreeChanged", {worktreeId:reviewedWorktreeId});

    for (const row of this.store.selectAll(`SELECT d.operation_id FROM child_session_delivery_operations d
      JOIN session_delivery_worktrees b ON b.worker_session_id=d.child_worker_session_id
      WHERE b.repository_id=? AND d.state='waiting' AND d.error_code=?
        AND (? IS NULL OR b.worktree_id=? OR json_extract(d.snapshot_json,'$.git.parentWorktreeId')=?)`, [repositoryId, COMMIT_WAIT, reviewedWorktreeId, reviewedWorktreeId, reviewedWorktreeId])) {
      void this.wake(row.operation_id);
    }
    for (const row of this.store.selectAll(`SELECT r.worker_session_id FROM coordination_shadow_reclamation r
      JOIN session_delivery_worktrees b ON b.worker_session_id=r.worker_session_id
      WHERE b.repository_id=? AND r.phase='delivery' AND r.last_error=? AND (? IS NULL OR b.worktree_id=?)`, [repositoryId, COMMIT_WAIT, reviewedWorktreeId, reviewedWorktreeId])) {
      void this.requestShadowDelivery(row.worker_session_id);
    }
  }
  recover({stage='released_descendants',after=''}={}) {
    const finish=(rows,key,next)=>({processed:rows.length,nextCursor:rows.length===10?{stage,after:rows.at(-1)[key]}:next?{stage:next,after:''}:null});
    if (stage === 'released_descendants') {
      // Publish already satisfied waits before doing any per-job recovery.
      // The wait deletion trigger requeues the same effect in this transaction.
      const rows = releaseCompletedChildWaits(this.store,after);
      return finish(rows,'effect_id','operations');
    }
    if(stage==='operations'){
      const rows=this.store.selectAll("SELECT operation_id,error_code FROM child_session_delivery_operations WHERE operation_id>? AND state IN ('queued','running','waiting') ORDER BY operation_id LIMIT 10",[after]);
      for (const row of rows) {
        // A previous host could park the job without notifying its reviewer.
        if (row.error_code === "CHILD_DELIVERY_CONFLICT_BLOCKED") {
          const operation = this.getOperation(row.operation_id);
          if (waitingForConflictRepair(operation)) this.onShadowBlocked(operation);
        }
        const wait = this.store.selectOne("SELECT effect_id FROM coordination_waits WHERE owner=? AND condition='session_idle'",[row.operation_id]);
        if (wait && !this.cleanupBlocker(this.getOperation(row.operation_id))) {
          this.store.db.run("DELETE FROM coordination_waits WHERE effect_id=?",[wait.effect_id]);
        }
        this.wake(row.operation_id);
      }
      return finish(rows,'operation_id','blocked');
    }
    if(stage==='blocked'){
      const rows=this.store.selectAll(`SELECT operation_id FROM child_session_delivery_operations
        WHERE operation_id>? AND state='blocked' AND (json_extract(actor_json,'$.type')='shadow_session'
          OR (phase='cleanup' AND error_code='CHILD_DELIVERY_CLEANUP_FAILED' AND json_extract(progress_json,'$.deletionOperationId') IS NOT NULL)
          OR (error_code IN ('CHILD_ARTIFACT_DELIVERABLE_MISSING','CHILD_DELIVERY_APPROVAL_INVALID','COMMIT_REVIEW_CHANGED') AND EXISTS (SELECT 1 FROM child_reclamation_receipts r WHERE r.operation_id=child_session_delivery_operations.operation_id AND r.completed_at IS NULL))
          OR (phase='code' AND error_code='STARTUP_ALLOCATION_PATH_MISSING' AND EXISTS(SELECT 1 FROM child_reclamation_receipts r WHERE r.operation_id=child_session_delivery_operations.operation_id AND r.completed_at IS NULL))
          OR (phase='code' AND error_code IN ('REPOSITORY_BUSY','CHILD_DELIVERY_GIT_PAUSED','UNTRACKED_MERGE_DECISION_REQUIRED','CHILD_DELIVERY_RECEIPT_MISSING','CHILD_DELIVERY_CHANGED')))
        ORDER BY operation_id LIMIT 10`,[after]);
      for(const row of rows){
      const blocked = this.repository.getOperation(row.operation_id);
      if ([DELIVERY_RECEIPT_MISSING,"CHILD_DELIVERY_CHANGED"].includes(blocked.errorCode) && this.resumeInterruptedCode(blocked)) continue;
      if (this.interruptedDelivery(blocked.operationId)) continue;
      if (blocked.errorCode === "STARTUP_ALLOCATION_PATH_MISSING") {
        if (unboundStartupId(this.store,this.store.getWorkerSession(blocked.workerSessionId))) this.retry(blocked.operationId);
        continue;
      }
      if (blocked.errorCode === "CHILD_ARTIFACT_DELIVERABLE_MISSING" || (blocked.errorCode === "CHILD_DELIVERY_APPROVAL_INVALID" && this.store.selectOne("SELECT 1 FROM child_reclamation_receipts WHERE operation_id=? AND completed_at IS NULL",[blocked.operationId]))) {this.retry(blocked.operationId);continue;}
      if (blocked.errorCode === "COMMIT_REVIEW_CHANGED") {
        this.retry(blocked.operationId);
        continue;
      }
      if (blocked.phase === "cleanup" && blocked.errorCode === "CHILD_DELIVERY_CLEANUP_FAILED" &&
          blocked.progress.deletionOperationId) {
        const deletion = this.deletionService.getOperation(blocked.progress.deletionOperationId);
        if (deletion?.state === "failed" && deletion.retryable && deletion.workerSessionId === blocked.workerSessionId &&
            deletion.input?.actor?.type === "child_delivery" && deletion.input.actor.id === blocked.operationId) {
          if (deletion.errorCode === "TASK_DELETE_FORBIDDEN" && deletion.stage === "cleanup"
              && this.store.selectOne(`SELECT 1 FROM logical_sessions t WHERE parent_logical_session_id=? AND ${ordinaryWorker()} AND deletion_status IS NOT 'deleted' LIMIT 1`,[blocked.workerSessionId])
              && !this.store.getWorkerSession(blocked.workerSessionId)?.deletion_worktree_removed_at && !deletion.result?.cleanup?.worktreeRemoved) {
            this.store.runInTransaction(() => {
              this.store.markWorkerSessionDeletion(blocked.workerSessionId,null);
              this.store.updateWorkerSessionDeletionOperation(deletion.operationId,{retryable:false});
              this.store.db.run("DELETE FROM worktree_cleanup_claims WHERE operation_id=?",[blocked.operationId]);
              const progress={...blocked.progress,codeDelivered:false,cleanupAttempt:(blocked.progress.cleanupAttempt ?? 0)+1};
              delete progress.gitJobId;
              delete progress.deletionOperationId;
              this.advance(blocked,{state:"queued",phase:"code",errorCode:null,errorMessage:null,progress});
              this.wake(blocked.operationId);
            });
            continue;
          }
          const artifactPhaseChanged = !blocked.progress.artifactCleanupRecoveryAttempted &&
            deletion.stage === "artifact_cleanup" && deletion.errorCode === "CHILD_DELIVERY_PHASE_CHANGED" &&
            deletion.input.artifactDisposition === "retain";
          // Startup re-enters ensureCleanup, which verifies the parent's Git evidence
          // and retires eligible superseded jobs before resuming this exact deletion.
          const integrationOccupied = deletion.stage === "cleanup" &&
            deletion.errorCode === "ACTIVE_WORKTREE_INTEGRATION_JOB" &&
            blocked.progress.codeDelivered && blocked.progress.artifactsDelivered;
          const sessionReleased = this.sessionCleanupReleased(blocked,deletion);
          if (deletion.errorCode === "SESSION_BUSY" && !sessionReleased) {
            this.park(blocked,{errorCode:"SESSION_BUSY",errorMessage:deletion.errorMessage},{condition:"session_idle"});
            continue;
          }
          const rolledBack = deletion.stage === "session_cleanup" && ["STORE_QUEUE_TIMEOUT","STORE_WRITE_NOT_COMMITTED"].includes(deletion.errorCode);
          if (artifactPhaseChanged || integrationOccupied || sessionReleased || rolledBack) {
            this.retry(blocked.operationId, {recoverArtifactCleanup:artifactPhaseChanged});
            continue;
          }
        }
      }
      if (blocked.phase === "code") {
        // Older hosts parked a temporary checkout or commit wait as a terminal failure.
        // Resume only the original delivery and its own recorded job.
        const job = ["CHILD_DELIVERY_GIT_PAUSED","UNTRACKED_MERGE_DECISION_REQUIRED"].includes(blocked.errorCode) && blocked.progress.gitJobId
          ? this.store.getWorktreeIntegrationJob(blocked.progress.gitJobId) : null;
        const linked = job && { ...job, ...job.details };
        if (blocked.errorCode === "REPOSITORY_BUSY" || (["paused","completed"].includes(linked?.status) && matchesDeliveryJob(linked, blocked.snapshot.git))) {
          this.retry(blocked.operationId);
          continue;
        }
      }
      if (blocked.actor.type !== "shadow_session") continue;
      if (blocked.errorCode === "SHADOW_REVIEW_CHANGED") {
        const review = this.store.selectOne("SELECT * FROM coordination_shadow_reclamation WHERE worker_session_id=?", [blocked.workerSessionId]);
        if (review && review.report_id + ":" + blocked.workerSessionId === blocked.approvalOperationId && this.reviewMatchesLatestDispatch(review)) {
          this.retry(blocked.operationId);
          continue;
        }
      }
      this.scheduleCleanupRetry(blocked);
      this.onShadowBlocked?.(blocked);
      }
      return finish(rows,'operation_id','deleted');
    }
    if(stage==='deleted'){
      const rows=this.store.selectAll(`SELECT t.logical_session_id AS worker_session_id FROM logical_sessions t WHERE ${ordinaryWorker()} AND t.logical_session_id>? AND t.deletion_status='deleted'
        AND (EXISTS(SELECT 1 FROM coordination_shadow_reclamation r WHERE r.worker_session_id=t.logical_session_id)
          OR EXISTS(SELECT 1 FROM child_reclamation_receipts r WHERE r.worker_session_id=t.logical_session_id AND r.completed_at IS NULL))
        ORDER BY t.logical_session_id LIMIT 10`,[after]);
      for(const row of rows)this.reclaimChild(row.worker_session_id);
      return finish(rows,'worker_session_id','reviews');
    }
    if(stage!=='reviews')throw failure('CHILD_RECOVERY_CURSOR_INVALID','无效的恢复游标。');
    const rows=this.store.selectAll(`SELECT r.worker_session_id FROM coordination_shadow_reclamation r
      JOIN logical_sessions t ON t.logical_session_id=r.worker_session_id AND ${ordinaryWorker()} WHERE r.worker_session_id>? AND COALESCE(t.deletion_status,'')<>'deleted' AND r.phase='delivery'
      AND NOT EXISTS(SELECT 1 FROM child_session_delivery_operations d WHERE d.approval_operation_id=r.report_id||':'||r.worker_session_id)
      ORDER BY r.worker_session_id LIMIT 10`,[after]);
    for(const row of rows)this.requestShadowDelivery(row.worker_session_id);
    return finish(rows,'worker_session_id',null);
  }
  cleanupBlocker(op) {
    const owner = isSelfDelivery(op) && this.store.getLogicalSession(op.actor.id)?.legacySessionId;
    const options = id => owner && id===owner ? {includeCount:false,deferChildInstructions:true} : undefined;
    const sessions = this.store.listSessionsByWorkerSession(op.workerSessionId);
    for (const session of sessions) {
      const reason = cleanupSessionBlocker(this.store,session,options(session.id));
      if (reason) return {id:session.id,reason};
    }
    const routes = op.snapshot.git && this.store.listLogicalSessionsByWorkspaceId(op.snapshot.git.worktreeId);
    for (const route of routes || []) {
      const reason = cleanupSessionBlocker(this.store,route.legacySessionId && this.store.getSession(route.legacySessionId),options(route.legacySessionId));
      if (reason) return {id:route.legacySessionId || route.logicalSessionId,reason};
    }
    return null;
  }
  sessionCleanupReleased(op,deletion) {
    return deletion?.state==="failed" && deletion.retryable && deletion.errorCode==="SESSION_BUSY" &&
      deletion.workerSessionId===op.workerSessionId && deletion.input?.actor?.type==="child_delivery" &&
      deletion.input.actor.id===op.operationId &&
      !this.cleanupBlocker(op);
  }
  onRuntimeEvent(type,payload) {
    if(type==="WorkerSessionChanged" && payload?.action==="child-delivery-state") return;
    // Never scan durable deliveries for token deltas or timeline updates.
    if (!acceptsChildDeliveryEvent(type)) return;
    const id=payload?.job?.id ?? payload?.entity?.id ?? payload?.jobId ?? payload?.id;
    const sessionId=payload?.sessionId ?? payload?.task?.sessionId ?? payload?.delivery?.sessionId ?? payload?.session?.id ?? id;
    const session=typeof sessionId === "string" ? this.store.getSession(sessionId) ??
      this.store.getSession(this.store.getLogicalSession(sessionId)?.legacySessionId) : null;
    if (session?.workerSessionId) {
      const blocked=this.store.selectOne(`SELECT operation_id FROM child_session_delivery_operations
        WHERE child_worker_session_id=? AND state='blocked' AND phase='cleanup' AND error_code='CHILD_DELIVERY_CLEANUP_FAILED'
        ORDER BY created_at DESC LIMIT 1`,[session.workerSessionId]);
      if (blocked) {
        const op=this.repository.getOperation(blocked.operation_id);
        const deletion=op.progress.deletionOperationId && this.deletionService.getOperation(op.progress.deletionOperationId);
        if (this.sessionCleanupReleased(op,deletion) && !this.interruptedDelivery(op.operationId)) this.retry(op.operationId);
      }
    }
    const resource=payload?.artifact ?? payload?.entity;
    const artifactWorkerSessionId=resource?.boundSessionId ? this.store.getSession(resource.boundSessionId)?.workerSessionId : null;
    const affected = new Set([session?.workerSessionId, artifactWorkerSessionId].filter(Boolean));
    const job = type === "WorktreeIntegrationJobChanged" ? payload?.job ?? payload?.entity : null;
    const worktreeId = payload?.worktreeId ?? payload?.worktree?.worktreeId ?? payload?.entity?.worktreeId ?? id;
    // Resume reviews admitted before Git preparation, including the crash window
    // before a delivery operation existed. Only lifecycle/resource events reach here.
    for (const row of this.store.selectAll(`SELECT r.worker_session_id,t.parent_logical_session_id,r.last_error,b.repository_id,b.worktree_id FROM coordination_shadow_reclamation r
      JOIN logical_sessions t ON t.logical_session_id=r.worker_session_id AND ${ordinaryWorker()} LEFT JOIN session_delivery_worktrees b ON b.worker_session_id=t.logical_session_id WHERE r.phase='delivery' AND COALESCE(t.deletion_status,'')=''
      AND NOT EXISTS(SELECT 1 FROM child_session_delivery_operations d WHERE d.approval_operation_id=r.report_id||':'||r.worker_session_id)`)) {
      if (row.last_error === COMMIT_WAIT) continue;
      const ownTreeChanged = ["GitWorktreeChanged","WorkspaceChanged"].includes(type) && worktreeId && worktreeId === row.worktree_id;
      const affectedResource = ownTreeChanged || (type === "ArtifactChanged" && artifactWorkerSessionId === row.worker_session_id);
      if (row.last_error?.startsWith("GIT_ARTIFACT_POLICY_REJECTED") && !affectedResource) continue;
      if (affectedResource || affected.has(row.worker_session_id) || affected.has(row.parent_logical_session_id) || (job?.repositoryId && job.repositoryId === row.repository_id)) {
        void this.requestShadowDelivery(row.worker_session_id);
      }
    }
    if (["conflict_waiting_for_user","conflict_resolution_blocked"].includes(job?.phase) || job?.status === "completed") {
      for (const row of this.store.selectAll(`SELECT operation_id FROM child_session_delivery_operations
        WHERE state='blocked' AND phase='code' AND error_code='CHILD_DELIVERY_CONFLICT_FAILED'
          AND json_extract(progress_json,'$.gitJobId')=?`, [job.id])) {
        const op = this.repository.getOperation(row.operation_id);
        if (matchesDeliveryJob(job,op.snapshot.git) && !this.interruptedDelivery(op.operationId)) this.retry(op.operationId);
      }
    }
    const changedTarget = job?.status === "completed" ? job.plan?.targetWorktreeId
      : type === "GitWorktreeChanged" ? worktreeId : null;
    if (changedTarget || job?.status === "completed") {
      for (const row of this.store.selectAll(`SELECT operation_id FROM child_session_delivery_operations
        WHERE state='blocked' AND phase='code' AND error_code IN ('CHILD_DELIVERY_GIT_PAUSED','UNTRACKED_MERGE_DECISION_REQUIRED')
          AND (json_extract(progress_json,'$.gitJobId')=? OR json_extract(snapshot_json,'$.git.parentWorktreeId')=?)`, [job?.id ?? null,changedTarget ?? null])) {
        const operation = this.repository.getOperation(row.operation_id);
        if ((operation.snapshot.git?.parentWorktreeId === changedTarget || matchesDeliveryJob(job, operation.snapshot.git))
          && !this.interruptedDelivery(operation.operationId)) this.retry(operation.operationId);
      }
    }
    for(const op of this.repository.listRecoverableOperations()) {
      if (op.errorCode === COMMIT_WAIT) continue;
      if((id && op.progress.gitJobId===id) || affected.has(op.workerSessionId) || affected.has(op.parentWorkerSessionId)
        || (op.errorCode === "REPOSITORY_BUSY" && job?.repositoryId && job.repositoryId === op.snapshot.git?.repositoryId)) void this.wake(op.operationId);
    }
  }
  read(id) { const op=this.repository.getOperation(id); return op && this.present(op); }
  listParentDeliveries(id,cursor,limit) {
    const page=this.repository.listParentDeliveries(id,cursor,limit);
    return {...page,items:page.items.map(op=>this.present(op))};
  }
  present(operation){return presentChildDelivery(this.store,operation);}
}
function failure(code,message){return Object.assign(new Error(message),{code,statusCode:409});}
