import { assertRootParent } from "../../domain/sessionAuthorization.mjs";
import { assertWorktreeAssignable } from "./sessionOwnershipRepository.mjs";
import { readChildOutlineActivity } from "./childOutlineActivity.mjs";
import { workerSessionSQL } from "../storedSessionProjection.mjs";
import { visibleWorkerSessionSQL } from "../workerSessionScope.mjs";
import { integrationRollbackTargets } from "../../domain/integrationRollbackPlan.mjs";
import { createHash } from "node:crypto";

const active = visibleWorkerSessionSQL("w");
export function taskHierarchyError(code, message = code, statusCode = 409) {
  return Object.assign(new Error(message), { code, statusCode });
}

// Only a fully observed, empty failure can leave the delivery dependency set.
// Compensation alone is not proof that an allocation never existed.
export function startupHasNoDeliveryResources(operation, isChild) {
  // A child must freeze its parent base BEFORE invoking workspace allocation.
  // A compensated failure before that boundary cannot own a delivery. Do not
  // extend this inference to roots (which have no parent-base boundary).
  if(!isChild || operation.state!=="failed_compensated" || operation.error_stage!=="worktree_preparation"
    || operation.compensation_state!=="completed" || operation.worktree_base_context_json!=null
    || ["worktree_id","allocation_json","logical_session_id","legacy_session_id","provider_binding_id",
      "binding_generation","worktree_prepared_at","session_bound_at","provider_bound_at","ready_at"]
      .some(key=>operation[key]!=null) || operation.initial_turn_state==="accepted") return false;
  try {
    const result=JSON.parse(operation.compensation_result_json);
    return result?.status==="completed" && result.failedStep===null
      && Array.isArray(result.completedSteps) && result.completedSteps.length===1 && result.completedSteps[0]==="task_claim_released";
  } catch { return false; }
}

export function classifyWorkerSessionDeliveryParticipation(record) {
  if (record.deleted_at || record.deletion_status === "deleted") return "excluded_deleted";
  if (record.creation_state === "ready" || record.legacy_session_id || record.has_delivery
    || record.has_session || record.has_startup_binding || record.has_receipt || record.has_allocation) return "required";
  if ((record.has_startup && !record.startups_proven_empty) || record.has_workspace_request) return "uncertain";
  if (record.creation_state === "failed" && record.evidence_complete === true) return "ignored_failed";
  return "pending";
}

// Owns no connection. All mutations participate in the Store transaction.
export class TaskHierarchyRepository {
  constructor(ports) { Object.assign(this, ports); }
  get db() { return this.getDatabase(); }

  assertParentForCreate({ projectId, parentWorkerSessionId }) {
    if (!parentWorkerSessionId) return null;
    const parent = this.getWorkerSession(parentWorkerSessionId);
    if (!parent || parent.project_id !== projectId) throw taskHierarchyError("TASK_PARENT_UNAVAILABLE");
    if (parent.archived || parent.lifecycle_state === "done" || parent.deletion_status || parent.creation_state !== "ready") {
      throw taskHierarchyError("TASK_PARENT_UNAVAILABLE");
    }
    assertRootParent(parent);
    return parent;
  }

  bumpHierarchyRevision(rootWorkerSessionId) {
    this.db.run(`UPDATE logical_sessions SET hierarchy_revision=hierarchy_revision+1
      WHERE logical_session_id=? AND ${workerSessionSQL("logical_sessions")}`, [rootWorkerSessionId]);
  }

  hasWorkerSessionChildren(workerSessionId) {
    return (this.readWorkerSessionDeliveryParticipation({parentWorkerSessionIds:[workerSessionId]}).byParentWorkerSessionId.get(workerSessionId) ?? []).some(row=>row.participates);
  }

  readWorkerSessionDeliveryParticipation({workerSessionIds=[],parentWorkerSessionIds=[]}={}) {
    const byWorkerSessionId=new Map(),byParentWorkerSessionId=new Map();
    for (const [column,values] of [["logical_session_id",workerSessionIds],["parent_logical_session_id",parentWorkerSessionIds]]) {
      const ids=[...new Set(values.filter(Boolean))];
      for(let offset=0;offset<ids.length;offset+=400) {
        const batch=ids.slice(offset,offset+400);
        const rows=this.selectAll(`SELECT t.logical_session_id AS id,t.parent_logical_session_id,t.project_id,t.title,t.revision,t.creation_state,
          t.deletion_status,t.deleted_at,t.legacy_session_id,t.lifecycle_state,d.worktree_id,d.binding_revision,
          d.worker_session_id IS NOT NULL AS has_delivery
          FROM logical_sessions t LEFT JOIN session_delivery_worktrees d ON d.worker_session_id=t.logical_session_id
          WHERE t.${column} IN (${batch.map(()=>"?").join(",")}) AND ${workerSessionSQL("t")} ORDER BY t.logical_session_id`,batch);
        // Ready and bound WorkerSessions already participate. Only unresolved failures
        // need historical evidence; batch those reads instead of scanning the
        // Session/startup tables once for every card on the page.
        const unresolved=rows.filter(row=>row.creation_state==="failed" && row.deletion_status!=="deleted"
          && !row.deleted_at && !row.legacy_session_id && !row.has_delivery);
        for(let start=0;start<unresolved.length;start+=100) {
          const pending=unresolved.slice(start,start+100),workerSessionIds=pending.map(row=>row.id);
          const placeholders=workerSessionIds.map(()=>"?").join(",");
          const evidence=this.selectAll(`SELECT worker_session_id,'has_startup' AS kind FROM project_session_startup_operations WHERE worker_session_id IN (${placeholders})
            UNION SELECT worker_session_id,'has_startup_binding' FROM project_session_startup_bindings WHERE worker_session_id IN (${placeholders})
            UNION SELECT o.worker_session_id,'has_receipt' FROM project_session_startup_receipts r JOIN project_session_startup_operations o
              ON o.startup_operation_id=r.startup_operation_id WHERE o.worker_session_id IN (${placeholders})
            UNION SELECT worker_session_id,'has_allocation' FROM project_session_startup_operations WHERE worker_session_id IN (${placeholders})
              AND (worktree_id IS NOT NULL OR logical_session_id IS NOT NULL OR legacy_session_id IS NOT NULL OR allocation_json IS NOT NULL)
            UNION SELECT o.worker_session_id,'has_allocation' FROM git_worktrees w JOIN project_session_startup_operations o
              ON o.startup_operation_id=w.created_by_startup_operation_id WHERE o.worker_session_id IN (${placeholders})
            UNION SELECT worker_session_id,'has_allocation' FROM execution_spaces WHERE worker_session_id IN (${placeholders})
            UNION SELECT worker_session_id,'has_workspace_request' FROM workspace_creation_requests WHERE worker_session_id IN (${placeholders})`,
          Array.from({length:7},()=>workerSessionIds).flat());
          const byId=new Map(pending.map(row=>[row.id,row]));
          for(const item of evidence) byId.get(item.worker_session_id)[item.kind]=true;
          const operations=this.selectAll(`SELECT * FROM project_session_startup_operations WHERE worker_session_id IN (${placeholders})`,workerSessionIds);
          for(const row of pending) row.startups_proven_empty=true;
          for(const operation of operations) {
            const row=byId.get(operation.worker_session_id);
            if(!startupHasNoDeliveryResources(operation,Boolean(row.parent_logical_session_id))) row.startups_proven_empty=false;
          }
        }
        for(const row of rows) {
          const participation=classifyWorkerSessionDeliveryParticipation({...row,evidence_complete:true});
          byWorkerSessionId.set(row.id,{...row,participation,participates:!["ignored_failed","excluded_deleted"].includes(participation)});
        }
      }
    }
    for(const row of [...byWorkerSessionId.values()].sort((a,b)=>a.id<b.id ? -1 : a.id>b.id ? 1 : 0)) {
      const children=byParentWorkerSessionId.get(row.parent_logical_session_id) ?? [];
      children.push(row);byParentWorkerSessionId.set(row.parent_logical_session_id,children);
    }
    return {byWorkerSessionId,byParentWorkerSessionId};
  }

  workerSessionHierarchyAncestors(workerSessions) {
    const byId=new Map(workerSessions.map(workerSession=>[workerSession.id,workerSession]));
    const visited=new Set();
    const ancestors=[];
    let pending=workerSessions;
    while(pending.length) {
      const scopes=new Map();
      for(const workerSession of pending) if(workerSession.parent_logical_session_id && !visited.has(workerSession.parent_logical_session_id)) {
        scopes.set(workerSession.parent_logical_session_id,workerSession.project_id);visited.add(workerSession.parent_logical_session_id);
      }
      pending=[];
      const ids=[...scopes.keys()];
      for(let offset=0;offset<ids.length;offset+=400) {
        const batch=ids.slice(offset,offset+400);
        const rows=this.selectAll(`SELECT t.*,t.logical_session_id AS id FROM logical_sessions t
          WHERE t.logical_session_id IN (${batch.map(()=>"?").join(",")}) AND ${workerSessionSQL("t")}
            AND t.deleted_at IS NULL AND t.deletion_status IS NOT 'deleted'`,batch);
        for(const parent of rows) if(parent.project_id===scopes.get(parent.id)) {
          pending.push(parent);
          if(!byId.has(parent.id)) {ancestors.push(parent);byId.set(parent.id,parent);}
        }
      }
    }
    return ancestors;
  }

  assertStandaloneWorktreeMutation({ worktreeIds = [], paths = [], readPaths = [], jobId = null, workerSessionDeletionOperationId = null }) {
    if (!worktreeIds.length && !paths.length && !readPaths.length) return;
    const ids = [...new Set(worktreeIds.filter(Boolean))];
    const locations = [...new Set([...paths,...readPaths].filter(Boolean))];
    if (!ids.length && !locations.length) return;
    const predicates = [
      ...(ids.length ? [`w.worktree_id IN (${ids.map(()=>"?").join(",")})`] : []),
      ...(locations.length ? [`(w.path IN (${locations.map(()=>"?").join(",")}) OR w.canonical_path IN (${locations.map(()=>"?").join(",")}))`] : [])
    ];
    const switching = this.selectOne(`SELECT 1 FROM project_branch_changes c
      JOIN project_git_bindings b ON c.project_id=b.project_id JOIN git_worktrees w ON
        (w.worktree_id=b.worktree_id OR w.worktree_id=json_extract(c.payload_json,'$.worktreeId'))
      WHERE (${predicates.join(" OR ")}) LIMIT 1`,[...ids,...locations,...locations]);
    if (switching) throw taskHierarchyError("PROJECT_BUSY","维护分支正在更换，请稍后重试。");
    const members = this.selectAll(`SELECT t.logical_session_id AS id,t.parent_logical_session_id FROM session_delivery_worktrees d
      JOIN logical_sessions t ON t.logical_session_id=d.worker_session_id AND ${workerSessionSQL("t")}
      JOIN git_worktrees w ON w.worktree_id=d.worktree_id
      WHERE (${predicates.join(" OR ")}) AND (t.parent_logical_session_id IS NOT NULL
        OR EXISTS (SELECT 1 FROM logical_sessions c WHERE c.parent_logical_session_id=t.logical_session_id AND ${workerSessionSQL("c")}
          AND c.deleted_at IS NULL AND c.deletion_status IS NOT 'deleted' ))`,
    [...ids,...locations,...locations]);
    const participation=this.readWorkerSessionDeliveryParticipation({parentWorkerSessionIds:members.filter(row=>!row.parent_logical_session_id).map(row=>row.id)});
    const protectedMembers=members.filter(row=>row.parent_logical_session_id || (participation.byParentWorkerSessionId.get(row.id) ?? []).some(child=>child.participates));
    const member=protectedMembers[0];
    if (member) {
      if (workerSessionDeletionOperationId) {
        const operation = this.selectOne("SELECT * FROM session_deletion_operations WHERE operation_id=?", [workerSessionDeletionOperationId]);
        const input = operation && JSON.parse(operation.input_json);
        const target = input?.target;
        const workerSession = operation && this.getWorkerSession(operation.worker_session_id);
        const binding = workerSession && this.getWorkerSessionDeliveryBinding(workerSession.id);
        const onlyTarget = ids.every(id => id === target?.worktreeId)
          && locations.every(path => path === target?.path);
        if (operation?.state === "running" && input.deleteWorktree !== false && workerSession?.deletion_status === "deleting"
          && target?.version === 1 && target.workerSessionId === workerSession.id && target.parentWorkerSessionId === (workerSession.parent_logical_session_id ?? null)
          && binding?.worktree_id === target.worktreeId && binding.repository_id === target.repositoryId
          && binding.binding_revision === target.bindingRevision && onlyTarget
          && !this.selectOne(`SELECT 1 FROM logical_sessions c WHERE c.parent_logical_session_id=? AND ${workerSessionSQL("c")}
            AND c.deleted_at IS NULL AND c.deletion_status IS NOT 'deleted' LIMIT 1`, [workerSession.id])
          && protectedMembers.every(row => row.id === workerSession.id)) return;
        throw taskHierarchyError("TASK_DELETE_SCOPE_INVALID", "The deletion operation no longer authorizes this Worktree.");
      }
      const job=jobId && this.selectOne("SELECT * FROM worktree_integration_jobs WHERE id=?",[jobId]);
      const details=job?.details_json ? JSON.parse(job.details_json) : null;
      const plan=details?.plan;
      const rollbackTargets=job?.status === "cancellation_requested" && job.phase === "rollback_running"
        ? integrationRollbackTargets({details}).map(target=>target.worktreeId) : null;
      const scope=plan?.taskScope;
      const graph=plan?.orchestration;
      if(graph?.version===1 && ["queued","running","paused","cancellation_requested"].includes(job?.status)) {
        // The graph is generated exclusively on the server and bound to the
        // reviewed candidate. Restrict each Git write to the active step.
        const reserved=new Set(plan.reservedWorktreeIds ?? []);
        const writable=new Set(rollbackTargets ?? plan.writeWorktreeIds ?? []);
        const graphMembers=this.selectAll(`SELECT worktree_id,path,canonical_path FROM git_worktrees w WHERE ${predicates.join(" OR ")}`,[...ids,...locations,...locations]);
        const rootsFresh=graph.groups.every(group=>{
          const workerSession=this.getWorkerSession(group.rootWorkerSessionId);
          return workerSession && !workerSession.archived && !workerSession.deletion_status
            && group.bindings.every(item=>{
              const binding=this.getWorkerSessionDeliveryBinding(item.workerSessionId),child=this.getWorkerSession(item.workerSessionId);
              return binding?.worktree_id===item.worktreeId
                && child?.project_id===workerSession.project_id && (child.parent_logical_session_id ?? null)===item.parentWorkerSessionId;
            });
        });
        const covered=protectedMembers.every(row=>graph.groups.some(group=>group.bindings.some(item=>item.workerSessionId===row.id)));
        if(rootsFresh && covered && graphMembers.length && graphMembers.every(tree=>reserved.has(tree.worktree_id))
          && ids.every(id=>graphMembers.some(tree=>tree.worktree_id===id && writable.has(id)))
          && paths.every(path=>graphMembers.some(tree=>(tree.path===path || tree.canonical_path===path) && writable.has(tree.worktree_id)))
          && readPaths.every(path=>graphMembers.some(tree=>tree.path===path || tree.canonical_path===path))) return;
        throw taskHierarchyError("TASK_HIERARCHY_SCOPE_REQUIRED", "The integration graph no longer authorizes this write.");
      }
      const root=scope && this.getWorkerSession(scope.rootWorkerSessionId);
      const binding=scope && this.getWorkerSessionDeliveryBinding(scope.rootWorkerSessionId);
      const actual=this.selectAll(`SELECT worktree_id FROM git_worktrees w WHERE ${predicates.join(" OR ")}`,[...ids,...locations,...locations]);
      const writePaths=[...new Set(paths.filter(Boolean))];
      const writable=new Set(rollbackTargets ?? plan?.writeWorktreeIds ?? []);
      const writes=this.selectAll(`SELECT worktree_id,path,canonical_path FROM git_worktrees WHERE worktree_id IN (${ids.map(()=>"?").join(",") || "NULL"})
        OR path IN (${writePaths.map(()=>"?").join(",") || "NULL"}) OR canonical_path IN (${writePaths.map(()=>"?").join(",") || "NULL"})`,[...ids,...writePaths,...writePaths]);
      if(scope?.version===1 && ["queued","running","paused","cancellation_requested"].includes(job?.status)
        && root && !root.deletion_status && binding && binding.repository_id===job.repository_id
        && actual.length && actual.every(w=>plan.reservedWorktreeIds?.includes(w.worktree_id))
        && writes.every(w=>writable.has(w.worktree_id)) && ids.every(id=>writes.some(w=>w.worktree_id===id))
        && writePaths.every(path=>writes.some(w=>w.path===path || w.canonical_path===path))) return;
      throw taskHierarchyError("TASK_HIERARCHY_SCOPE_REQUIRED", "Use the parent-scoped integration workflow; legacy main-branch operations cannot mutate this delivery.");
    }
  }

  hierarchySummaries(workerSessionIds) {
    const ids = [...new Set(workerSessionIds)];
    const output = new Map();
    const current = [];
    for (let offset = 0; offset < ids.length; offset += 400) {
      const batch = ids.slice(offset, offset + 400);
      const placeholders = batch.map(() => "?").join(",");
      const participation = this.readWorkerSessionDeliveryParticipation({parentWorkerSessionIds:batch});
      const outline = readChildOutlineActivity((sql,args) => this.selectAll(sql,args), batch, participation.byWorkerSessionId);
      const reclaimBatches = new Map();
      // Each workerSession owns one receipt. Sum active batches only. Native requests
      // without a batch are independent and must not absorb historical totals.
      for (const progress of this.selectAll(`SELECT parent_worker_session_id,sum(total) total,sum(completed) completed FROM (
        SELECT r.parent_worker_session_id,count(*) total,count(r.completed_at) completed
        FROM child_reclamation_receipts r LEFT JOIN session_coordination_dispatches d ON d.dispatch_id=r.dispatch_id
        WHERE r.parent_worker_session_id IN (${placeholders})
        GROUP BY r.parent_worker_session_id,COALESCE(d.progress_batch_id,r.worker_session_id) HAVING count(r.completed_at)<count(*)
      ) GROUP BY parent_worker_session_id`,batch)) {
        reclaimBatches.set(progress.parent_worker_session_id, {completed:progress.completed,total:progress.total});
      }
      const receipts=new Map(this.selectAll(`SELECT a.*,s.payload_json,d.binding_revision AS current_binding_revision
        FROM session_integration_acceptances a JOIN session_integration_snapshots s ON s.snapshot_id=a.snapshot_id
        JOIN logical_sessions t ON t.logical_session_id=a.worker_session_id AND ${workerSessionSQL("t")}
        LEFT JOIN session_delivery_worktrees d ON d.worker_session_id=t.logical_session_id
        WHERE t.logical_session_id IN (${placeholders}) AND a.receipt_id=json_extract(CASE WHEN json_valid(t.acceptance_assessment_json) THEN t.acceptance_assessment_json ELSE '{}' END,'$.integrationReceiptId')`,batch).map(row=>[row.worker_session_id,row]));
      const childrenByParent=new Map([...participation.byParentWorkerSessionId]
        .map(([id,children])=>[id,children.filter(child=>child.participates)]));
      const rows = this.selectAll(`SELECT t.*, t.logical_session_id AS id, p.hierarchy_revision AS root_revision,
        p.project_id AS parent_project_id,d.worktree_id AS delivery_worktree_id,d.binding_revision
        FROM logical_sessions t LEFT JOIN logical_sessions p ON p.logical_session_id=t.parent_logical_session_id
          AND ${workerSessionSQL("p")} AND p.deleted_at IS NULL AND p.deletion_status IS NOT 'deleted'
        LEFT JOIN session_delivery_worktrees d ON d.worker_session_id=t.logical_session_id
        WHERE t.logical_session_id IN (${placeholders}) AND ${workerSessionSQL("t")}
          AND t.deleted_at IS NULL AND t.deletion_status IS NOT 'deleted'`, batch);
      for (const row of rows) {
        current.push(row);
        const participatingChildren=childrenByParent.get(row.id) ?? [];
        row.child_count=participatingChildren.length;
        row.completed_count=participatingChildren.filter(child=>child.lifecycle_state==="done").length;
        let acceptance={state:row.child_count ? "not_recorded" : "not_applicable",receiptId:null,testedHeadOid:null,reason:null};
        const receipt=receipts.get(row.id);
        if(receipt && row.child_count) {
          let snapshot,assessment;
          try {snapshot=JSON.parse(receipt.payload_json);assessment=JSON.parse(row.acceptance_assessment_json);} catch { /* corrupt records cannot authorize */ }
          const children=childrenByParent.get(row.id) ?? [];
          const stale=!snapshot || !Array.isArray(snapshot.children) || assessment?.status!=="passed" || snapshot.hierarchyRevision!==row.hierarchy_revision
            || snapshot.bindingRevision!==receipt.current_binding_revision || snapshot.taskRevision!==row.revision
            || children.length!==snapshot.children.length || children.some((child,index)=>{
              const frozen=snapshot.children[index];
              return !frozen || child.id!==frozen.workerSessionId || child.revision!==frozen.taskRevision
                || child.worktree_id!==frozen.worktreeId || child.binding_revision!==frozen.bindingRevision;
            });
          acceptance={state:stale ? "stale" : "not_proven",receiptId:receipt.receipt_id,testedHeadOid:snapshot?.parentHeadOid ?? null,
            reason:stale ? "INTEGRATION_ACCEPTANCE_STALE" : "INTEGRATION_ACCEPTANCE_RECHECK_REQUIRED"};
        }
        const valid = !row.parent_logical_session_id || (row.root_revision && row.parent_project_id === row.project_id);
        const unavailable = !valid ? "TASK_PARENT_INVALID"
          : row.parent_logical_session_id ? "CHILD_TASK_MANAGEMENT_FORBIDDEN"
          : row.archived || row.lifecycle_state === "done" || row.deletion_status || row.creation_state !== "ready" ? "TASK_PARENT_UNAVAILABLE" : null;
        output.set(row.id, {
          version: 1, rootWorkerSessionId: row.parent_logical_session_id ?? row.id, depth: row.parent_logical_session_id ? 1 : 0,
          ...(row.logical_session_id ? { logicalSessionId: row.logical_session_id,
            parentLogicalSessionId: row.parent_logical_session_id ?? null } : {}),
          revision: row.root_revision ?? row.hierarchy_revision,
          runningChildCount: participatingChildren.filter(child => outline.byWorkerSession.get(child.id)?.state === "running").length,
          decisionChildCount: participatingChildren.filter(child => outline.byWorkerSession.get(child.id)?.state === "waiting_input").length,
          childCount: row.child_count, completedChildCount: row.completed_count,
          ...(reclaimBatches.has(row.id) ? {reclamationBatch:reclaimBatches.get(row.id)} : {}),
          ...(outline.byWorkerSession.has(row.id) ? {activity:outline.byWorkerSession.get(row.id)} : {}),
          ...(outline.placeholders.has(row.id) ? {pendingChildren:outline.placeholders.get(row.id)} : {}),
          activeChildCount: row.child_count - row.completed_count,
          deliveryWorktreeId: row.delivery_worktree_id ?? null, bindingRevision: row.binding_revision ?? null,
          actions: { createChild: { available: !unavailable, reason: unavailable } },
          acceptance
        });
      }
    }
    const family=new Map([...current,...this.workerSessionHierarchyAncestors(current)].map(workerSession=>[workerSession.id,workerSession]));
    for(const workerSession of current) {
      let root=workerSession,depth=0;
      const seen=new Set([workerSession.id]);
      while(root.parent_logical_session_id) {
        const parent=family.get(root.parent_logical_session_id);
        if(!parent || seen.has(parent.id) || parent.project_id!==workerSession.project_id) break;
        seen.add(parent.id);root=parent;depth++;
      }
      Object.assign(output.get(workerSession.id),{rootWorkerSessionId:root.id,depth,revision:workerSession.hierarchy_revision,
        ...(root.logical_session_id ? {rootLogicalSessionId:root.logical_session_id} : {})});
    }
    return output;
  }

  listWorkerSessionHierarchyPage({ projectId, parentWorkerSessionId = null, query = "", includeCompleted = true, includeArchived = false, limit = 50, cursor = null }) {
    const text = String(query).trim().slice(0, 512);
    const mode = text ? "search" : parentWorkerSessionId ? "children" : "roots";
    if (!this.getProject(projectId)) throw taskHierarchyError("PROJECT_NOT_FOUND", "Project not found", 404);
    if (parentWorkerSessionId) {
      const parent = this.getWorkerSession(parentWorkerSessionId);
      if (!parent || parent.project_id !== projectId) throw taskHierarchyError("TASK_PARENT_UNAVAILABLE");
    }
    const queryHash = createHash("sha256").update(JSON.stringify([projectId,mode,parentWorkerSessionId,text,includeCompleted,includeArchived])).digest("hex");
    let after = null;
    if (cursor) {
      try { after = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")); } catch { /* reject below */ }
      if (after?.queryHash !== queryHash || !Number.isInteger(after?.rank)
        || typeof after.updatedAt !== "string" || typeof after.id !== "string") {
        throw taskHierarchyError("INVALID_CURSOR", "Cursor belongs to another hierarchy scope", 400);
      }
    }
    const count = Math.max(1, Math.min(100, Number(limit) || 50));
    const rank = "CASE WHEN lifecycle_state='done' THEN 1 ELSE 0 END";
    const terms = text.split(/\s+/u).filter(Boolean).slice(0,8).map(term => `%${term.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`);
    const rows = this.selectAll(`SELECT w.*,logical_session_id AS id,${rank} AS completion_rank FROM logical_sessions w
      WHERE project_id=? AND ${active}
      ${mode === "roots" ? "AND parent_logical_session_id IS NULL" : mode === "children" ? "AND parent_logical_session_id=?" : ""}
      ${!includeCompleted ? "AND (lifecycle_state<>'done' OR deletion_status='delete_failed')" : ""}
      ${!includeArchived ? "AND archived=0" : ""}
      ${terms.length ? `AND (${terms.map(() => "title LIKE ? ESCAPE '\\'").join(" OR ")})` : ""}
      ${after ? `AND (${rank}>? OR (${rank}=? AND updated_at<?) OR (${rank}=? AND updated_at=? AND logical_session_id<?))` : ""}
      ORDER BY completion_rank ASC,updated_at DESC,logical_session_id DESC LIMIT ?`,
    [projectId,...(mode === "children" ? [parentWorkerSessionId] : []),...terms,
      ...(after ? [after.rank,after.rank,after.updatedAt,after.rank,after.updatedAt,after.id] : []),count+1]);
    const items = rows.slice(0,count).map(({ completion_rank: _,...row }) => row);
    const parentIDs = [...new Set([...(parentWorkerSessionId ? [parentWorkerSessionId] : []),...items.map(t=>t.parent_logical_session_id).filter(Boolean)])];
    const ancestors = parentIDs.length ? this.selectAll(`SELECT w.*,logical_session_id AS id FROM logical_sessions w WHERE project_id=? AND ${active} AND logical_session_id IN (${parentIDs.map(()=>"?").join(",")})`, [projectId,...parentIDs]) : [];
    const tail = rows[count-1];
    return { schemaVersion:1,scope:{projectId,mode,parentWorkerSessionId,queryHash},items,ancestors,
      hasMore:rows.length>count,nextCursor:rows.length>count ? Buffer.from(JSON.stringify({queryHash,rank:tail.completion_rank,updatedAt:tail.updated_at,id:tail.id})).toString("base64url") : null };
  }

  getWorkerSessionDeliveryBinding(workerSessionId) {
    return this.selectOne("SELECT * FROM session_delivery_worktrees WHERE worker_session_id=?", [workerSessionId]);
  }

  bindWorkerSessionDeliveryWorktree({ workerSessionId, repositoryId, worktreeId, startupOperationId, baseContext = null }) {
    const workerSession = this.getWorkerSession(workerSessionId);
    if (!workerSession || workerSession.deletion_status) throw taskHierarchyError("TASK_DELIVERY_BINDING_UNPROVEN");
    const existing = this.getWorkerSessionDeliveryBinding(workerSessionId);
    if (existing) {
      if (existing.worktree_id !== worktreeId || existing.repository_id !== repositoryId) throw taskHierarchyError("TASK_DELIVERY_BINDING_CHANGED");
      return existing;
    }
    assertWorktreeAssignable(this, worktreeId);
    const proof = this.selectOne(`SELECT o.worker_session_id,o.repository_id,o.worktree_id FROM project_session_startup_operations o
      JOIN project_session_startup_receipts r ON r.startup_operation_id=o.startup_operation_id
      WHERE o.startup_operation_id=? AND o.state='ready' AND o.project_id=? AND o.logical_session_id=?`, [startupOperationId,workerSession.project_id,workerSession.id]);
    if (!proof || proof.worker_session_id !== workerSessionId || proof.repository_id !== repositoryId || proof.worktree_id !== worktreeId) {
      throw taskHierarchyError("TASK_DELIVERY_BINDING_UNPROVEN");
    }
    const now = new Date().toISOString();
    this.db.run(`INSERT INTO session_delivery_worktrees
      (worker_session_id,repository_id,worktree_id,startup_operation_id,base_worktree_id,base_commit_oid,base_tree_oid,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`, [workerSessionId,repositoryId,worktreeId,startupOperationId,baseContext?.parentWorktreeId ?? null,
      baseContext?.baseCommitOid ?? null,baseContext?.baseTreeOid ?? null,now,now]);
    this.bumpHierarchyRevision(workerSession.parent_logical_session_id ?? workerSession.id);
    this.scheduleSave();
    return this.getWorkerSessionDeliveryBinding(workerSessionId);
  }
}
