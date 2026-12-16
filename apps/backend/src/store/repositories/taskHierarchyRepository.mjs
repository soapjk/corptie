import { readChildOutlineActivity } from "./childOutlineActivity.mjs";
import { integrationBlocksWorkspaceCapture } from "../../domain/worktreeCreationScope.mjs";
import { integrationRollbackTargets } from "../../domain/integrationRollbackPlan.mjs";
import { createHash } from "node:crypto";

const active = "COALESCE(deletion_status,'') <> 'deleted' AND creation_state='ready'";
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

export function classifyTaskDeliveryParticipation(record) {
  if (record.deletion_status === "deleted") return "excluded_deleted";
  if (record.creation_state === "ready" || record.current_session_id || record.has_delivery
    || record.has_session || record.has_startup_binding || record.has_receipt || record.has_allocation) return "required";
  if ((record.has_startup && !record.startups_proven_empty) || record.has_workspace_request) return "uncertain";
  if (record.creation_state === "failed" && record.evidence_complete === true) return "ignored_failed";
  return "pending";
}

// Owns no connection. All mutations participate in the Store transaction.
export class TaskHierarchyRepository {
  constructor(ports) { Object.assign(this, ports); }
  get db() { return this.getDatabase(); }

  assertParentForCreate({ projectId, parentTaskId }) {
    if (!parentTaskId) return null;
    const parent = this.getTask(parentTaskId);
    if (!parent || parent.project_id !== projectId) throw taskHierarchyError("TASK_PARENT_UNAVAILABLE");
    if (parent.archived || parent.lifecycle_state === "done" || parent.deletion_status || parent.creation_state !== "ready") {
      throw taskHierarchyError("TASK_PARENT_UNAVAILABLE");
    }
    return parent;
  }

  bumpHierarchyRevision(rootTaskId) {
    this.db.run("UPDATE tasks SET hierarchy_revision=hierarchy_revision+1 WHERE id=?", [rootTaskId]);
  }

  hasTaskChildren(taskId) {
    return (this.readTaskDeliveryParticipation({parentTaskIds:[taskId]}).byParentTaskId.get(taskId) ?? []).some(row=>row.participates);
  }

  readTaskDeliveryParticipation({taskIds=[],parentTaskIds=[]}={}) {
    const byTaskId=new Map(),byParentTaskId=new Map();
    for (const [column,values] of [["id",taskIds],["parent_task_id",parentTaskIds]]) {
      const ids=[...new Set(values.filter(Boolean))];
      for(let offset=0;offset<ids.length;offset+=400) {
        const batch=ids.slice(offset,offset+400);
        const rows=this.selectAll(`SELECT t.id,t.parent_task_id,t.project_id,t.title,t.revision,t.creation_state,
          t.deletion_status,t.current_session_id,t.lifecycle_state,d.worktree_id,d.binding_revision,
          d.task_id IS NOT NULL AS has_delivery
          FROM task_presentation t LEFT JOIN task_delivery_worktrees d ON d.task_id=t.id
          WHERE t.${column} IN (${batch.map(()=>"?").join(",")}) ORDER BY t.id`,batch);
        // Ready and bound Tasks already participate. Only unresolved failures
        // need historical evidence; batch those reads instead of scanning the
        // Session/startup tables once for every card on the page.
        const unresolved=rows.filter(row=>row.creation_state==="failed" && row.deletion_status!=="deleted"
          && !row.current_session_id && !row.has_delivery);
        for(let start=0;start<unresolved.length;start+=100) {
          const pending=unresolved.slice(start,start+100),taskIds=pending.map(row=>row.id);
          const placeholders=taskIds.map(()=>"?").join(",");
          const evidence=this.selectAll(`SELECT task_id,'has_session' AS kind FROM sessions WHERE task_id IN (${placeholders})
            UNION SELECT task_id,'has_startup' FROM project_session_startup_operations WHERE task_id IN (${placeholders})
            UNION SELECT task_id,'has_startup_binding' FROM project_session_startup_bindings WHERE task_id IN (${placeholders})
            UNION SELECT o.task_id,'has_receipt' FROM project_session_startup_receipts r JOIN project_session_startup_operations o
              ON o.startup_operation_id=r.startup_operation_id WHERE o.task_id IN (${placeholders})
            UNION SELECT task_id,'has_allocation' FROM project_session_startup_operations WHERE task_id IN (${placeholders})
              AND (worktree_id IS NOT NULL OR logical_session_id IS NOT NULL OR legacy_session_id IS NOT NULL OR allocation_json IS NOT NULL)
            UNION SELECT o.task_id,'has_allocation' FROM git_worktrees w JOIN project_session_startup_operations o
              ON o.startup_operation_id=w.created_by_startup_operation_id WHERE o.task_id IN (${placeholders})
            UNION SELECT task_id,'has_allocation' FROM execution_spaces WHERE task_id IN (${placeholders})
            UNION SELECT task_id,'has_workspace_request' FROM workspace_creation_requests WHERE task_id IN (${placeholders})`,
          Array.from({length:8},()=>taskIds).flat());
          const byId=new Map(pending.map(row=>[row.id,row]));
          for(const item of evidence) byId.get(item.task_id)[item.kind]=true;
          const operations=this.selectAll(`SELECT * FROM project_session_startup_operations WHERE task_id IN (${placeholders})`,taskIds);
          for(const row of pending) row.startups_proven_empty=true;
          for(const operation of operations) {
            const row=byId.get(operation.task_id);
            if(!startupHasNoDeliveryResources(operation,Boolean(row.parent_task_id))) row.startups_proven_empty=false;
          }
        }
        for(const row of rows) {
          const participation=classifyTaskDeliveryParticipation({...row,evidence_complete:true});
          byTaskId.set(row.id,{...row,participation,participates:!["ignored_failed","excluded_deleted"].includes(participation)});
        }
      }
    }
    for(const row of [...byTaskId.values()].sort((a,b)=>a.id<b.id ? -1 : a.id>b.id ? 1 : 0)) {
      const children=byParentTaskId.get(row.parent_task_id) ?? [];
      children.push(row);byParentTaskId.set(row.parent_task_id,children);
    }
    return {byTaskId,byParentTaskId};
  }

  taskHierarchyAncestors(tasks) {
    const byId=new Map(tasks.map(task=>[task.id,task]));
    const visited=new Set();
    const ancestors=[];
    let pending=tasks;
    while(pending.length) {
      const scopes=new Map();
      for(const task of pending) if(task.parent_task_id && !visited.has(task.parent_task_id)) {
        scopes.set(task.parent_task_id,task.project_id);visited.add(task.parent_task_id);
      }
      pending=[];
      const ids=[...scopes.keys()];
      for(let offset=0;offset<ids.length;offset+=400) {
        const batch=ids.slice(offset,offset+400);
        const rows=this.selectAll(`SELECT t.*,l.logical_session_id FROM task_presentation t
          LEFT JOIN logical_sessions l ON l.legacy_session_id=t.current_session_id
            AND l.project_id=t.project_id AND l.deleted_at IS NULL
            AND (l.historical_task_id IS NULL OR l.historical_task_id=t.id)
          WHERE t.id IN (${batch.map(()=>"?").join(",")}) AND COALESCE(t.deletion_status,'')<>'deleted'`,batch);
        for(const parent of rows) if(parent.project_id===scopes.get(parent.id)) {
          pending.push(parent);
          if(!byId.has(parent.id)) {ancestors.push(parent);byId.set(parent.id,parent);}
        }
      }
    }
    return ancestors;
  }

  assertStandaloneWorktreeMutation({ worktreeIds = [], paths = [], readPaths = [], jobId = null, taskDeletionOperationId = null }) {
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
    const members = this.selectAll(`SELECT t.id,t.parent_task_id FROM task_delivery_worktrees d
      JOIN task_presentation t ON t.id=d.task_id JOIN git_worktrees w ON w.worktree_id=d.worktree_id
      WHERE (${predicates.join(" OR ")}) AND (t.parent_task_id IS NOT NULL
        OR EXISTS (SELECT 1 FROM tasks c WHERE c.parent_task_id=t.id AND COALESCE(c.deletion_status,'')<>'deleted'))`,
    [...ids,...locations,...locations]);
    const participation=this.readTaskDeliveryParticipation({parentTaskIds:members.filter(row=>!row.parent_task_id).map(row=>row.id)});
    const protectedMembers=members.filter(row=>row.parent_task_id || (participation.byParentTaskId.get(row.id) ?? []).some(child=>child.participates));
    const member=protectedMembers[0];
    if (member) {
      if (taskDeletionOperationId) {
        const operation = this.selectOne("SELECT * FROM task_deletion_operations WHERE operation_id=?", [taskDeletionOperationId]);
        const input = operation && JSON.parse(operation.input_json);
        const target = input?.target;
        const task = operation && this.getTask(operation.task_id);
        const binding = task && this.getTaskDeliveryBinding(task.id);
        const onlyTarget = ids.every(id => id === target?.worktreeId)
          && locations.every(path => path === target?.path);
        if (operation?.state === "running" && input.deleteWorktree !== false && task?.deletion_status === "deleting"
          && target?.version === 1 && target.taskId === task.id && target.parentTaskId === (task.parent_task_id ?? null)
          && binding?.worktree_id === target.worktreeId && binding.repository_id === target.repositoryId
          && binding.binding_revision === target.bindingRevision && onlyTarget
          && !this.selectOne("SELECT 1 FROM tasks WHERE parent_task_id=? AND COALESCE(deletion_status,'')<>'deleted' LIMIT 1", [task.id])
          && protectedMembers.every(row => row.id === task.id)) return;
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
          const task=this.getTask(group.rootTaskId);
          const children=(this.readTaskDeliveryParticipation({parentTaskIds:[group.rootTaskId]}).byParentTaskId.get(group.rootTaskId) ?? []).filter(child=>child.participates);
          return task && !task.archived && !task.deletion_status
            && group.bindings.every(item=>{
              const binding=this.getTaskDeliveryBinding(item.taskId),child=this.getTask(item.taskId);
              return binding?.worktree_id===item.worktreeId
                && child?.project_id===task.project_id && (child.parent_task_id ?? null)===item.parentTaskId;
            });
        });
        const covered=protectedMembers.every(row=>graph.groups.some(group=>group.bindings.some(item=>item.taskId===row.id)));
        if(rootsFresh && covered && graphMembers.length && graphMembers.every(tree=>reserved.has(tree.worktree_id))
          && ids.every(id=>graphMembers.some(tree=>tree.worktree_id===id && writable.has(id)))
          && paths.every(path=>graphMembers.some(tree=>(tree.path===path || tree.canonical_path===path) && writable.has(tree.worktree_id)))
          && readPaths.every(path=>graphMembers.some(tree=>tree.path===path || tree.canonical_path===path))) return;
        throw taskHierarchyError("TASK_HIERARCHY_SCOPE_REQUIRED", "The integration graph no longer authorizes this write.");
      }
      const root=scope && this.getTask(scope.rootTaskId);
      const binding=scope && this.getTaskDeliveryBinding(scope.rootTaskId);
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

  hierarchySummaries(taskIds) {
    const ids = [...new Set(taskIds)];
    const output = new Map();
    const current = [];
    for (let offset = 0; offset < ids.length; offset += 400) {
      const batch = ids.slice(offset, offset + 400);
      const placeholders = batch.map(() => "?").join(",");
      const participation = this.readTaskDeliveryParticipation({parentTaskIds:batch});
      const outline = readChildOutlineActivity((sql,args) => this.selectAll(sql,args), batch, participation.byTaskId);
      const reclaimBatches = new Map();
      // Each task owns one receipt. Sum active batches only. Native requests
      // without a batch are independent and must not absorb historical totals.
      for (const progress of this.selectAll(`SELECT parent_task_id,sum(total) total,sum(completed) completed FROM (
        SELECT r.parent_task_id,count(*) total,count(r.completed_at) completed
        FROM child_reclamation_receipts r LEFT JOIN task_coordination_dispatches d ON d.dispatch_id=r.dispatch_id
        WHERE r.parent_task_id IN (${placeholders})
        GROUP BY r.parent_task_id,COALESCE(d.progress_batch_id,r.task_id) HAVING count(r.completed_at)<count(*)
      ) GROUP BY parent_task_id`,batch)) {
        reclaimBatches.set(progress.parent_task_id, {completed:progress.completed,total:progress.total});
      }
      const receipts=new Map(this.selectAll(`SELECT a.*,s.payload_json,d.binding_revision AS current_binding_revision
        FROM task_integration_acceptances a JOIN task_integration_snapshots s ON s.snapshot_id=a.snapshot_id
        JOIN task_presentation t ON t.id=a.task_id LEFT JOIN task_delivery_worktrees d ON d.task_id=t.id
        WHERE t.id IN (${placeholders}) AND a.receipt_id=json_extract(CASE WHEN json_valid(t.acceptance_assessment_json) THEN t.acceptance_assessment_json ELSE '{}' END,'$.integrationReceiptId')`,batch).map(row=>[row.task_id,row]));
      const childrenByParent=new Map([...participation.byParentTaskId]
        .map(([id,children])=>[id,children.filter(child=>child.participates)]));
      const rows = this.selectAll(`SELECT t.*, p.hierarchy_revision AS root_revision,
        p.project_id AS parent_project_id, p.parent_task_id AS grandparent_task_id,
        d.worktree_id AS delivery_worktree_id, d.binding_revision,
        l.logical_session_id, l.parent_logical_session_id
        FROM task_presentation t LEFT JOIN tasks p ON p.id=t.parent_task_id
        LEFT JOIN task_delivery_worktrees d ON d.task_id=t.id
        LEFT JOIN logical_sessions l ON l.legacy_session_id=t.current_session_id
          AND (l.project_id IS NULL OR l.project_id=t.project_id) AND l.deleted_at IS NULL
          AND (l.historical_task_id IS NULL OR l.historical_task_id=t.id)
        WHERE t.id IN (${placeholders})`, batch);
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
              return !frozen || child.id!==frozen.taskId || child.revision!==frozen.taskRevision
                || child.worktree_id!==frozen.worktreeId || child.binding_revision!==frozen.bindingRevision;
            });
          acceptance={state:stale ? "stale" : "not_proven",receiptId:receipt.receipt_id,testedHeadOid:snapshot?.parentHeadOid ?? null,
            reason:stale ? "INTEGRATION_ACCEPTANCE_STALE" : "INTEGRATION_ACCEPTANCE_RECHECK_REQUIRED"};
        }
        const valid = !row.parent_task_id || (row.root_revision && row.parent_project_id === row.project_id);
        const unavailable = !valid ? "TASK_PARENT_INVALID"
          : row.archived || row.lifecycle_state === "done" || row.deletion_status || row.creation_state !== "ready" ? "TASK_PARENT_UNAVAILABLE" : null;
        output.set(row.id, {
          version: 1, rootTaskId: row.parent_task_id ?? row.id, depth: row.parent_task_id ? 1 : 0,
          ...(row.logical_session_id ? { logicalSessionId: row.logical_session_id,
            parentLogicalSessionId: row.parent_logical_session_id ?? null } : {}),
          revision: row.root_revision ?? row.hierarchy_revision,
          runningChildCount: participatingChildren.filter(child => outline.byTask.get(child.id)?.state === "running").length,
          decisionChildCount: participatingChildren.filter(child => outline.byTask.get(child.id)?.state === "waiting_input").length,
          childCount: row.child_count, completedChildCount: row.completed_count,
          ...(reclaimBatches.has(row.id) ? {reclamationBatch:reclaimBatches.get(row.id)} : {}),
          ...(outline.byTask.has(row.id) ? {activity:outline.byTask.get(row.id)} : {}),
          ...(outline.placeholders.has(row.id) ? {pendingChildren:outline.placeholders.get(row.id)} : {}),
          activeChildCount: row.child_count - row.completed_count,
          deliveryWorktreeId: row.delivery_worktree_id ?? null, bindingRevision: row.binding_revision ?? null,
          actions: { createChild: { available: !unavailable, reason: unavailable } },
          acceptance
        });
      }
    }
    const family=new Map([...current,...this.taskHierarchyAncestors(current)].map(task=>[task.id,task]));
    for(const task of current) {
      let root=task,depth=0;
      const seen=new Set([task.id]);
      while(root.parent_task_id) {
        const parent=family.get(root.parent_task_id);
        if(!parent || seen.has(parent.id) || parent.project_id!==task.project_id) break;
        seen.add(parent.id);root=parent;depth++;
      }
      Object.assign(output.get(task.id),{rootTaskId:root.id,depth,revision:task.hierarchy_revision,
        ...(root.logical_session_id ? {rootLogicalSessionId:root.logical_session_id} : {})});
    }
    return output;
  }

  listTaskHierarchyPage({ projectId, parentTaskId = null, query = "", includeCompleted = true, includeArchived = false, limit = 50, cursor = null }) {
    const text = String(query).trim().slice(0, 512);
    const mode = text ? "search" : parentTaskId ? "children" : "roots";
    if (!this.getProject(projectId)) throw taskHierarchyError("PROJECT_NOT_FOUND", "Project not found", 404);
    if (parentTaskId) {
      const parent = this.getTask(parentTaskId);
      if (!parent || parent.project_id !== projectId) throw taskHierarchyError("TASK_PARENT_UNAVAILABLE");
    }
    const queryHash = createHash("sha256").update(JSON.stringify([projectId,mode,parentTaskId,text,includeCompleted,includeArchived])).digest("hex");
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
    const rows = this.selectAll(`SELECT *,${rank} AS completion_rank FROM task_presentation
      WHERE project_id=? AND ${active}
      ${mode === "roots" ? "AND parent_task_id IS NULL" : mode === "children" ? "AND parent_task_id=?" : ""}
      ${!includeCompleted ? "AND lifecycle_state<>'done'" : ""}
      ${!includeArchived ? "AND archived=0" : ""}
      ${terms.length ? `AND (${terms.map(() => "title LIKE ? ESCAPE '\\'").join(" OR ")})` : ""}
      ${after ? `AND (${rank}>? OR (${rank}=? AND updated_at<?) OR (${rank}=? AND updated_at=? AND id<?))` : ""}
      ORDER BY completion_rank ASC,updated_at DESC,id DESC LIMIT ?`,
    [projectId,...(mode === "children" ? [parentTaskId] : []),...terms,
      ...(after ? [after.rank,after.rank,after.updatedAt,after.rank,after.updatedAt,after.id] : []),count+1]);
    const items = rows.slice(0,count).map(({ completion_rank: _,...row }) => row);
    const parentIDs = [...new Set([...(parentTaskId ? [parentTaskId] : []),...items.map(t=>t.parent_task_id).filter(Boolean)])];
    const ancestors = parentIDs.length ? this.selectAll(`SELECT * FROM task_presentation WHERE project_id=? AND ${active} AND id IN (${parentIDs.map(()=>"?").join(",")})`, [projectId,...parentIDs]) : [];
    const tail = rows[count-1];
    return { schemaVersion:1,scope:{projectId,mode,parentTaskId,queryHash},items,ancestors,
      hasMore:rows.length>count,nextCursor:rows.length>count ? Buffer.from(JSON.stringify({queryHash,rank:tail.completion_rank,updatedAt:tail.updated_at,id:tail.id})).toString("base64url") : null };
  }

  getTaskDeliveryBinding(taskId) {
    return this.selectOne("SELECT * FROM task_delivery_worktrees WHERE task_id=?", [taskId]);
  }

  bindTaskDeliveryWorktree({ taskId, repositoryId, worktreeId, startupOperationId, baseContext = null }) {
    const existing = this.getTaskDeliveryBinding(taskId);
    if (existing) {
      if (existing.worktree_id !== worktreeId || existing.repository_id !== repositoryId) throw taskHierarchyError("TASK_DELIVERY_BINDING_CHANGED");
      return existing;
    }
    const proof = this.selectOne(`SELECT o.task_id,o.repository_id,o.worktree_id FROM project_session_startup_operations o
      JOIN project_session_startup_receipts r ON r.startup_operation_id=o.startup_operation_id
      WHERE o.startup_operation_id=? AND o.state='ready'`, [startupOperationId]);
    if (!proof || proof.task_id !== taskId || proof.repository_id !== repositoryId || proof.worktree_id !== worktreeId) {
      throw taskHierarchyError("TASK_DELIVERY_BINDING_UNPROVEN");
    }
    const now = new Date().toISOString();
    this.db.run(`INSERT INTO task_delivery_worktrees
      (task_id,repository_id,worktree_id,startup_operation_id,base_worktree_id,base_commit_oid,base_tree_oid,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`, [taskId,repositoryId,worktreeId,startupOperationId,baseContext?.parentWorktreeId ?? null,
      baseContext?.baseCommitOid ?? null,baseContext?.baseTreeOid ?? null,now,now]);
    const task = this.getTask(taskId);
    this.bumpHierarchyRevision(task.parent_task_id ?? task.id);
    this.scheduleSave();
    return this.getTaskDeliveryBinding(taskId);
  }
}
