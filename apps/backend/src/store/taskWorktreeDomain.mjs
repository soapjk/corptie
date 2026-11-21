import {isMainThread} from "node:worker_threads";
import {taskHierarchyError as error} from "./repositories/taskHierarchyRepository.mjs";
import {sessionHasActiveRun} from "../utils/sessionPresentation.mjs";
import {integrationBlocksWorkspaceCapture} from "../domain/worktreeCreationScope.mjs";
class TaskWorktreeDatabase {
 constructor(store){if(isMainThread)throw new Error("Task delivery data requires the database Worker.");this.store=store;}
  deliveryChildren(taskId) {
    return (this.store.readTaskDeliveryParticipation({parentTaskIds:[taskId]}).byParentTaskId.get(taskId) ?? [])
      .filter(child=>child.participates);
  }

  deliveryFailure(task, binding, reason) {
    const detail = {
      WORKTREE_UNAVAILABLE: "父任务的工作区不可用",
      STARTUP_PROOF_MISSING_OR_AMBIGUOUS: "无法从启动记录确定父任务的工作区",
      STARTUP_PROOF_MISSING: "父任务的工作区启动记录缺失",
      DELIVERY_PROOF_MISMATCH: "父任务的工作区关联与启动记录不一致",
      DELIVERY_BINDING_MISSING: "父任务的工作区关联缺失",
      TASK_STARTUP_INCOMPLETE: "父任务的工作区尚未准备完成",
      FAILED_TASK_WITH_DELIVERY_EVIDENCE: "父任务的工作区启动失败"
    }[reason] ?? reason;
    return Object.assign(error("PARENT_WORKTREE_REQUIRED", `${detail}；恢复该工作区后可重试原派发。`), {
      retryable: true,
      diagnosis:{taskId:task.id,parentTaskId:task.parent_task_id ?? null,worktreeId:binding?.worktree_id ?? null,
        taskTitle:task.title,sessionId:task.current_session_id ?? null,reason,
        recovery:"Return to task selection. Recover this task's startup or delivery binding before retrying; no resources were modified."}
    });
  }

  assertIdle(ids,includeQueued=false) {
    for(const id of ids) for(const logical of this.store.listLogicalSessionsByWorkspaceId?.(id) ?? []) {
      const session=this.store.getSession(logical.legacySessionId);
      const blocker=sessionHasActiveRun(session)
        ? {reason:session.status==="blocked" ? "WAITING_APPROVAL" : "ACTIVE_TURN"}
        : this.store.getSessionRuntimeBlocker?.(logical.legacySessionId, { includeQueued }) ?? null;
      if(blocker) {
        const title=session?.title || logical.title || logical.legacySessionId || id;
        const reason={ACTIVE_TURN:"is still running",WAITING_APPROVAL:"is waiting for input or approval",
          UNSETTLED_DELIVERY:`has unfinished message deliveries (${blocker.count ?? "unknown"})`,
          BACKGROUND_OPERATION:"has unfinished background work"}[blocker.reason];
        throw Object.assign(error("TASK_HIERARCHY_BUSY", `Session "${title}" ${reason}. Finish that work before retrying integration.`), {
          busyContext:{worktreeId:id,sessionId:logical.logicalSessionId ?? logical.legacySessionId,sessionTitle:title,...blocker}
        });
      }
    }
  }

  resolveTaskDelivery(taskId,{allowAdoption=true}={}) {
    const task = this.store.getTask(taskId);
    if (!task) throw error("TASK_PARENT_UNAVAILABLE");
    let binding = this.store.getTaskDeliveryBinding(taskId);
    if(task.creation_state!=="ready") throw this.deliveryFailure(task,binding,
      task.creation_state==="failed" ? "FAILED_TASK_WITH_DELIVERY_EVIDENCE" : "TASK_STARTUP_INCOMPLETE");
    if (!binding) {
      if(!allowAdoption) throw this.deliveryFailure(task,binding,"DELIVERY_BINDING_MISSING");
      // Legacy adoption requires exactly one proven ready allocation. Never
      // infer ownership from a Session's latest cwd or Git association order.
      const proofs = this.store.selectAll(`SELECT o.startup_operation_id,o.repository_id,o.worktree_id
        FROM work_session_startup_operations o JOIN work_session_startup_receipts r
          ON r.startup_operation_id=o.startup_operation_id
        WHERE o.task_id=? AND o.state='ready'`, [taskId]);
      if (proofs.length !== 1) throw this.deliveryFailure(task,binding,"STARTUP_PROOF_MISSING_OR_AMBIGUOUS");
      const proof = proofs[0];
      const candidate = { repository_id: proof.repository_id, worktree_id: proof.worktree_id,
        startup_operation_id: proof.startup_operation_id };
      this.validateDeliveryProof(task, candidate);
      binding = this.store.runInTransaction(() => this.store.getTaskDeliveryBinding(taskId)
        ?? this.store.bindTaskDeliveryWorktree({taskId,
          repositoryId:proof.repository_id,worktreeId:proof.worktree_id,startupOperationId:proof.startup_operation_id}));
    }
    const inventory = this.validateDeliveryProof(task, binding);
    return { task, binding, inventory };
  }

  validateDeliveryProof(task, binding) {
    const taskId = task.id;
    const inventory = this.store.getGitWorktree(binding.worktree_id);
    const proof = this.store.selectOne(`SELECT o.task_id,o.repository_id,o.worktree_id FROM work_session_startup_operations o
      JOIN work_session_startup_receipts r ON r.startup_operation_id=o.startup_operation_id
      WHERE o.startup_operation_id=? AND o.state='ready'`, [binding.startup_operation_id]);
    if (!inventory || inventory.availability !== "available" || inventory.isMain || inventory.isDetached
      || inventory.repositoryId !== binding.repository_id || !proof || proof.task_id !== taskId
      || proof.worktree_id !== inventory.worktreeId || proof.repository_id !== binding.repository_id
      || this.store.getTaskWorkspaceContext(task)?.repository?.id !== binding.repository_id) {
      throw this.deliveryFailure(task,binding,!inventory || inventory.availability!=="available"
        ? "WORKTREE_UNAVAILABLE" : !proof ? "STARTUP_PROOF_MISSING" : "DELIVERY_PROOF_MISMATCH");
    }
    return inventory;
  }

  assertBaseBinding(task, base) {
    const parent = this.store.getTask(base.parentTaskId);
    const binding = this.store.getTaskDeliveryBinding(base.parentTaskId);
    if (!task || task.parent_task_id !== base.parentTaskId || !parent
      || parent.work_id !== task.work_id || !binding
      || binding.worktree_id!==base.parentWorktreeId || binding.binding_revision!==base.parentBindingRevision
      || binding.repository_id!==this.store.getTaskWorkspaceContext(task)?.repository?.id) throw error("TASK_DELIVERY_BINDING_CHANGED");
    // Sibling creation and subsequent parent commits intentionally do not
    // invalidate the already captured commit. Only this relationship/binding does.
  }

}
export const taskWorktreeDomainHandlers=Object.freeze({
 readTaskDeliveryChildren:(store,id)=>new TaskWorktreeDatabase(store).deliveryChildren(id),
 readTaskDeliveryProof:(store,id)=>new TaskWorktreeDatabase(store).resolveTaskDelivery(id,{allowAdoption:false}),
 resolveTaskDeliveryProof:(store,id)=>new TaskWorktreeDatabase(store).resolveTaskDelivery(id,{allowAdoption:true}),
 assertTaskWorktreesIdle:(store,ids,queued)=>new TaskWorktreeDatabase(store).assertIdle(ids,queued),
 assertTaskStartupBaseBinding:(store,task,base)=>new TaskWorktreeDatabase(store).assertBaseBinding(store.getTask(task.id),base),
 readTaskHierarchyDecoration(store,repositoryId){
  const rows=store.selectAll(`SELECT t.*,d.worktree_id,d.binding_revision FROM task_delivery_worktrees d JOIN tasks t ON t.id=d.task_id WHERE d.repository_id=? AND COALESCE(t.deletion_status,'')<>'deleted'`,[repositoryId]);
  const ids=new Set(rows.map(t=>t.id));const parents=[];
  for(const id of new Set(rows.map(t=>t.parent_task_id).filter(id=>id&&!ids.has(id)))){const task=store.getTask(id);if(task)parents.push(task);}
  const participation=store.readTaskDeliveryParticipation({parentTaskIds:rows.map(t=>t.id)});
  return {rows,parents,byParentTaskId:[...participation.byParentTaskId],byTaskId:[...participation.byTaskId]};
 },
 readTaskStartupBase(store,startupOperationId,taskId,repositoryId){
  const task=store.getTask(taskId),operation=store.selectOne("SELECT * FROM work_session_startup_operations WHERE startup_operation_id=?",[startupOperationId]);
  if(!task?.parent_task_id)return {task,operation:null};
  if(!operation||operation.task_id!==taskId||operation.repository_id!==repositoryId)throw error("START_REFERENCE_INVALID");
  const base=operation.worktree_base_context_json?JSON.parse(operation.worktree_base_context_json):null;
  if(base)new TaskWorktreeDatabase(store).assertBaseBinding(task,base);
  return {task,operation,base};
 },
 assertTaskWorkspaceCaptureAllowed(store,repositoryId,worktreeId){
  const jobs=store.selectAll(`SELECT * FROM worktree_integration_jobs WHERE repository_id=? AND status IN ('queued','running','paused','cancellation_requested','replanning')`,[repositoryId]);
  const trees=store.listGitWorktrees(repositoryId);
  if(jobs.some(job=>integrationBlocksWorkspaceCapture(job,worktreeId,trees)))throw error("TASK_HIERARCHY_BUSY");
  return true;
 },
 freezeTaskStartupBase(store,startupOperationId,taskId,base){
  const domain=new TaskWorktreeDatabase(store),task=store.getTask(taskId);
  domain.assertBaseBinding(task,base);
  const operation=store.selectOne("SELECT * FROM work_session_startup_operations WHERE startup_operation_id=?",[startupOperationId]);
  if(!operation||operation.task_id!==taskId||operation.state!=='allocated')throw error("START_REFERENCE_INVALID");
  if(operation.worktree_base_context_json){const prior=JSON.parse(operation.worktree_base_context_json);domain.assertBaseBinding(task,prior);return prior;}
  const binding=store.getTaskDeliveryBinding(base.parentTaskId),parent=store.getTask(base.parentTaskId);
  if(binding.binding_revision!==base.parentBindingRevision||binding.worktree_id!==base.parentWorktreeId||parent.hierarchy_revision!==base.hierarchyRevision)throw error("TASK_DELIVERY_BINDING_CHANGED");
  store.db.run(`UPDATE work_session_startup_operations SET worktree_base_context_json=? WHERE startup_operation_id=? AND worktree_base_context_json IS NULL`,[JSON.stringify(base),startupOperationId]);
  store.scheduleSave();return base;
 }
});
export function createTaskWorktreeDatabaseDomain(store){return new TaskWorktreeDatabase(store);}
