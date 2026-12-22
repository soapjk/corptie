import { primaryWorker } from "./projectWorkspaceDataOwnership.mjs";
import {isMainThread} from "node:worker_threads";
import {taskHierarchyError as error} from "./repositories/taskHierarchyRepository.mjs";
import {sessionHasActiveRun} from "../utils/sessionPresentation.mjs";
import {workspaceCaptureMode} from "../domain/worktreeCreationScope.mjs";
class TaskWorktreeDatabase {
 constructor(store){if(isMainThread)throw new Error("Task delivery data requires the database Worker.");this.store=store;}
  deliveryChildren(workerSessionId) {
    return (this.store.readWorkerSessionDeliveryParticipation({parentWorkerSessionIds:[workerSessionId]}).byParentWorkerSessionId.get(workerSessionId) ?? [])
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
      diagnosis:{workerSessionId:task.id,parentWorkerSessionId:task.parent_logical_session_id ?? null,worktreeId:binding?.worktree_id ?? null,
        taskTitle:task.title,sessionId:task.legacy_session_id ?? null,reason,
        recovery:"Return to task selection. Recover this task's startup or delivery binding before retrying; no resources were modified."}
    });
  }

  assertIdle(ids,includeQueued=false) {
    for(const id of ids) for(const logical of this.store.listLogicalSessionsByWorkspaceId?.(id) ?? []) {
      const session=this.store.getSession(logical.legacySessionId);
      const blocker=sessionHasActiveRun(session)
        ? {reason:session.status==="blocked" ? "WAITING_APPROVAL" : "ACTIVE_TURN"}
        : this.store.getSessionRuntimeBlocker?.(logical.legacySessionId, { includeQueued, includeDeliveries: false }) ?? null;
      if(blocker) {
        const title=session?.title || logical.title || logical.legacySessionId || id;
        const reason={ACTIVE_TURN:"is still running",WAITING_APPROVAL:"is waiting for input or approval",
          BACKGROUND_OPERATION:"has unfinished background work"}[blocker.reason];
        throw Object.assign(error("TASK_HIERARCHY_BUSY", `Session "${title}" ${reason}. Finish that work before retrying integration.`), {
          busyContext:{worktreeId:id,sessionId:logical.logicalSessionId ?? logical.legacySessionId,sessionTitle:title,...blocker}
        });
      }
    }
  }

  resolveWorkerSessionDelivery(workerSessionId,{allowAdoption=true,inspectCandidate=false,expected=null}={}) {
    const task = this.store.getWorkerSession(workerSessionId);
    if (!task || task.id !== workerSessionId || task.deletion_status) throw error("TASK_PARENT_UNAVAILABLE");
    let binding = this.store.getWorkerSessionDeliveryBinding(workerSessionId);
    if(task.creation_state!=="ready") throw this.deliveryFailure(task,binding,
      task.creation_state==="failed" ? "FAILED_TASK_WITH_DELIVERY_EVIDENCE" : "TASK_STARTUP_INCOMPLETE");
    if (!binding) {
      if(!allowAdoption) throw this.deliveryFailure(task,binding,"DELIVERY_BINDING_MISSING");
      // Legacy adoption requires exactly one proven ready allocation. Never
      // infer ownership from a Session's latest cwd or Git association order.
      const proofs = this.store.selectAll(`SELECT o.startup_operation_id,o.repository_id,o.worktree_id
        FROM project_session_startup_operations o JOIN project_session_startup_receipts r
          ON r.startup_operation_id=o.startup_operation_id
        WHERE o.worker_session_id=? AND o.state='ready'`, [workerSessionId]);
      if (proofs.length !== 1) throw this.deliveryFailure(task,binding,"STARTUP_PROOF_MISSING_OR_AMBIGUOUS");
      const proof = proofs[0];
      const candidate = { repository_id: proof.repository_id, worktree_id: proof.worktree_id,
        startup_operation_id: proof.startup_operation_id };
      const registration = this.validateDeliveryProof(task, candidate);
      if (inspectCandidate) return { task, binding: candidate, inventory: registration };
      if (expected?.worktreeId !== candidate.worktree_id || expected?.repositoryId !== candidate.repository_id
        || expected.startupOperationId !== candidate.startup_operation_id) throw this.deliveryFailure(task, candidate, "DELIVERY_PROOF_MISMATCH");
      binding = this.store.runInTransaction(() => this.store.getWorkerSessionDeliveryBinding(workerSessionId)
        ?? this.store.bindWorkerSessionDeliveryWorktree({workerSessionId,
          repositoryId:proof.repository_id,worktreeId:proof.worktree_id,startupOperationId:proof.startup_operation_id}));
    }
    const inventory = this.validateDeliveryProof(task, binding);
    return { task, binding, inventory };
  }

  validateDeliveryProof(task, binding) {
    const workerSessionId = task.id;
    const inventory = this.store.getGitWorktree(binding.worktree_id);
    const proof = this.store.selectOne(`SELECT o.worker_session_id,o.logical_session_id,o.project_id,o.repository_id,o.worktree_id,
      b.canonical_worktree_path FROM project_session_startup_operations o
      JOIN project_session_startup_receipts r ON r.startup_operation_id=o.startup_operation_id
        AND r.provider_binding_id=o.provider_binding_id AND r.binding_generation=o.binding_generation
      JOIN project_session_startup_bindings b ON b.startup_operation_id=o.startup_operation_id
        AND b.provider_binding_id=r.provider_binding_id AND b.binding_generation=r.binding_generation
        AND b.worker_session_id=o.worker_session_id AND b.logical_session_id=o.logical_session_id
        AND b.status='ready' AND b.project_id=o.project_id AND b.repository_id=o.repository_id AND b.worktree_id=o.worktree_id
      WHERE o.startup_operation_id=? AND o.state='ready'`, [binding.startup_operation_id]);
    if (binding.worker_session_id && binding.worker_session_id!==workerSessionId
      || !inventory || inventory.availability !== "available" || inventory.isMain
      || this.store.selectOne("SELECT 1 FROM project_git_bindings WHERE worktree_id=?", [inventory.worktreeId])
      || inventory.repositoryId !== binding.repository_id || !proof || proof.worker_session_id !== workerSessionId
      || proof.logical_session_id !== workerSessionId || proof.project_id !== task.project_id
      || proof.canonical_worktree_path !== (inventory.canonicalPath || inventory.path)
      || proof.worktree_id !== inventory.worktreeId || proof.repository_id !== binding.repository_id
      || this.store.getWorkerSessionWorkspaceContext(task)?.repository?.id !== binding.repository_id) {
      throw this.deliveryFailure(task,binding,!inventory || inventory.availability!=="available"
        ? "WORKTREE_UNAVAILABLE" : !proof ? "STARTUP_PROOF_MISSING" : "DELIVERY_PROOF_MISMATCH");
    }
    return inventory;
  }

  assertBaseBinding(task, base) {
    const parent = this.store.getWorkerSession(base.parentWorkerSessionId);
    const binding = this.store.getWorkerSessionDeliveryBinding(base.parentWorkerSessionId);
    if (!task || task.parent_logical_session_id !== base.parentWorkerSessionId || !parent
      || parent.project_id !== task.project_id || parent.archived || parent.deletion_status || !binding
      || binding.worktree_id!==base.parentWorktreeId || binding.binding_revision!==base.parentBindingRevision
      || binding.repository_id!==this.store.getWorkerSessionWorkspaceContext(task)?.repository?.id) throw error("TASK_DELIVERY_BINDING_CHANGED");
    // Sibling creation and subsequent parent commits intentionally do not
    // invalidate the already captured commit. Only this relationship/binding does.
  }

}
export const taskWorktreeDomainHandlers=Object.freeze({
 readWorkerSessionDeliveryChildren:(store,id)=>new TaskWorktreeDatabase(store).deliveryChildren(id),
 readWorkerSessionDeliveryProof:(store,id,inspectCandidate=false)=>new TaskWorktreeDatabase(store).resolveWorkerSessionDelivery(id,{allowAdoption:inspectCandidate,inspectCandidate}),
 resolveWorkerSessionDeliveryProof:(store,id,expected)=>new TaskWorktreeDatabase(store).resolveWorkerSessionDelivery(id,{allowAdoption:true,expected}),
 assertWorkerSessionWorktreesIdle:(store,ids,queued)=>new TaskWorktreeDatabase(store).assertIdle(ids,queued),
 assertWorkerSessionStartupBaseBinding:(store,task,base)=>new TaskWorktreeDatabase(store).assertBaseBinding(store.getWorkerSession(task.id),base),
 readWorkerSessionHierarchyDecoration(store,repositoryId){
  const rows=store.selectAll(`SELECT t.*,t.logical_session_id AS id,d.worktree_id,d.binding_revision
    FROM session_delivery_worktrees d JOIN logical_sessions t ON t.logical_session_id=d.worker_session_id
    WHERE d.repository_id=? AND ${primaryWorker} AND t.deleted_at IS NULL AND t.deletion_status IS NOT 'deleted'`,[repositoryId]);
  const ids=new Set(rows.map(t=>t.id));const parents=[];
  for(const id of new Set(rows.map(t=>t.parent_logical_session_id).filter(id=>id&&!ids.has(id)))){const task=store.getWorkerSession(id);if(task)parents.push(task);}
  const participation=store.readWorkerSessionDeliveryParticipation({parentWorkerSessionIds:rows.map(t=>t.id)});
  return {rows,parents,byParentWorkerSessionId:[...participation.byParentWorkerSessionId],byWorkerSessionId:[...participation.byWorkerSessionId]};
 },
 assertWorkerSessionWorkspaceCaptureAllowed(store,repositoryId,worktreeId){
  const jobs=store.selectAll(`SELECT * FROM worktree_integration_jobs WHERE repository_id=? AND status IN ('queued','running','paused','cancellation_requested','replanning')`,[repositoryId]);
  const trees=store.listGitWorktrees(repositoryId);
  const modes=jobs.map(job=>workspaceCaptureMode(job,worktreeId,trees));
  if(modes.includes("blocked"))throw error("TASK_HIERARCHY_BUSY");
  return {snapshotOnly:modes.includes("snapshot"),branchName:trees.find(tree=>tree.worktreeId===worktreeId)?.branchName};
 },

});
export function createTaskWorktreeDatabaseDomain(store){return new TaskWorktreeDatabase(store);}
