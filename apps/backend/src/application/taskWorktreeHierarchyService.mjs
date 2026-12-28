import {asyncMap} from "../utils/asyncCollections.mjs";
import { assertTaskWorktree, maintenanceTree, projectGitBinding } from "../runtime/projectGitTarget.mjs";
import { integrationBlocksWorkspaceCapture } from "../domain/worktreeCreationScope.mjs";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { realpath } from "node:fs/promises";
import { taskHierarchyError as error } from "../store/repositories/taskHierarchyRepository.mjs";
import { TaskIntegrationAcceptanceService, hierarchyDigest } from "./taskIntegrationAcceptanceService.mjs";
import { sessionHasActiveRun } from "../utils/sessionPresentation.mjs";
import { gitScalarOutput } from "../utils/gitScalarOutput.mjs";

import { AsyncLocalStorage } from "node:async_hooks";
// Scoped to host-created Git delivery operations; unrelated integrations keep their idle checks.
export const deliveryMergeTarget = new AsyncLocalStorage();
export function deliveryOwnsWorktree(id) {
  const delivery = deliveryMergeTarget.getStore();
  return Boolean(delivery && (id === delivery.target || id === delivery.stoppedSource));
}
function isReclamationMerge(input) {
  const delivery = deliveryMergeTarget.getStore();
  return Boolean(delivery?.stoppedSource && input.targetWorktreeId === delivery.target &&
    input.sourceWorktreeIds?.length === 1 && input.sourceWorktreeIds[0] === delivery.stoppedSource);
}
const execFile = promisify(execFileCallback);
async function runGit(path, args) {
  return (await execFile("git", ["-C", path, ...args], { encoding:"utf8", timeout:15000, maxBuffer:1024*1024 })).stdout;
}

// Project capability; never depends on an Agent Provider or its configuration.
export class TaskWorktreeHierarchyService {
  constructor({ store, execGit = runGit }) { this.store = store; this.git = execGit; }
  async scalar(path, args) { return gitScalarOutput(await this.git(path, args)); }

  async deliveryChildren(workerSessionId) { return (await this.store.readWorkerSessionDeliveryChildren(workerSessionId)); }
  async inspectChildDeliveryChanges(childWorkerSessionId, observation=null) {
    const item = observation?.item ?? (await this.resolveWorkerSessionDelivery(childWorkerSessionId, { allowAdoption: false }));
    if(!observation) await this.assertClean(item.inventory);
    const path = item.inventory.canonicalPath || item.inventory.path;
    const currentHeadOid = observation?.headOid ?? await this.scalar(path, ["rev-parse", "HEAD"]);
    const baseCommitOid = item.binding.base_commit_oid;
    const baseTreeOid = item.binding.base_tree_oid;
    const currentTreeOid = currentHeadOid===baseCommitOid && baseTreeOid
      ? baseTreeOid : await this.scalar(path, ["rev-parse", `${currentHeadOid}^{tree}`]);
    // Legacy deliveries without a frozen base cannot prove an exemption.
    const changeState = !baseCommitOid || !baseTreeOid ? "unavailable"
      : currentHeadOid === baseCommitOid && currentTreeOid === baseTreeOid ? "no_changes"
      : currentTreeOid === baseTreeOid ? "history_only" : "code_changes";
    if(!observation) {
      await this.assertClean(item.inventory);
      if (await this.scalar(path, ["rev-parse", "HEAD"]) !== currentHeadOid) throw error("WORKTREE_STATE_CHANGED");
    }
    return { workerSessionId: childWorkerSessionId, parentWorkerSessionId: item.task.parent_logical_session_id, worktreeId: item.binding.worktree_id,
      baseCommitOid, baseTreeOid, currentHeadOid, currentTreeOid, changeState };
  }

  async inspectIntegrationRequirement(rootWorkerSessionId) {
    const root = (await this.resolveWorkerSessionDelivery(rootWorkerSessionId, { allowAdoption: false }));
    await this.assertClean(root.inventory);
    const parentHeadOid = await this.scalar(root.inventory.canonicalPath || root.inventory.path, ["rev-parse", "HEAD"]);
    const children = [];
    for (const child of (await this.deliveryChildren(rootWorkerSessionId))) children.push(await this.inspectChildDeliveryChanges(child.id));
    return { requirement: children.some(child => !["no_changes", "history_only"].includes(child.changeState)) ? "required" : "none",
      parentHeadOid, hierarchyRevision: root.task.hierarchy_revision, bindingRevision: root.binding.binding_revision, children };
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

  async resolveOperationScope(repositoryId, input, inspection) {
    const scope=input.taskScope;
    const ids=[...input.sourceWorktreeIds,input.targetWorktreeId];
    if (isReclamationMerge(input)) {
      return { taskScope:scope, baseHeadOid:inspection.worktrees.find(w=>w.worktreeId===input.targetWorktreeId)?.headOid,
        syncStrategy:null, mergeStrategy:"merge", reservedWorktreeIds:ids, writeWorktreeIds:[input.targetWorktreeId] };
    }
    if(!scope) { (await this.store.assertStandaloneWorktreeMutation?.({worktreeIds:ids})); return null; }
    const allowed=["version","rootWorkerSessionId","rootLogicalSessionId","action","expectedHierarchyRevision","expectedBindingRevision","acceptanceReceiptId"];
    if(Object.keys(scope).some(k=>!allowed.includes(k)) || scope.version!==1
      || !["merge_children","sync_children","sync_main","promote_parent"].includes(scope.action)
      || input.sourceWorktreeIds.length>100 || new Set(input.sourceWorktreeIds).size!==input.sourceWorktreeIds.length
      || input.sourceWorktreeIds.includes(input.targetWorktreeId)) throw error("TASK_HIERARCHY_CHANGED");
    const root=await this.resolveScopedDelivery(scope);
    const participatingChildren=(await this.deliveryChildren(root.task.id));
    if(participatingChildren.some(child=>child.project_id!==root.task.project_id || child.parent_logical_session_id!==root.task.id)) throw error("TASK_PARENT_INVALID");
    if(scope.action!=="promote_parent" && (root.task.archived || root.task.lifecycle_state==="done" || root.task.deletion_status)) throw error("TASK_PARENT_UNAVAILABLE");
    if(root.binding.repository_id!==repositoryId) throw error("TASK_PARENT_INVALID");
    const childOperation=["merge_children","sync_children"].includes(scope.action);
    if (!childOperation && root.task.parent_logical_session_id) throw error("CHILD_TARGET_NOT_PARENT");
    const isSync=["sync_children","sync_main"].includes(scope.action);
    if((isSync && !["sync","one_way_sync"].includes(input.operationType ?? input.type))
      || (!isSync && !["merge","batch_merge"].includes(input.operationType ?? input.type))) throw error("CHILD_TARGET_NOT_PARENT");
    const binding = !childOperation && await projectGitBinding(this.store, repositoryId, root.task.project_id, inspection.projectGitBinding);
    const main = !childOperation && maintenanceTree(inspection.worktrees, binding);
    const targetId=childOperation ? root.binding.worktree_id : main?.worktreeId;
    if(input.targetWorktreeId!==targetId) throw error("CHILD_TARGET_NOT_PARENT");
    const children=participatingChildren.map(({id,worktree_id,binding_revision})=>({id,worktree_id,binding_revision}));
    if(childOperation) {
      const childIds=new Set(children.map(c=>c.worktree_id));
      if(input.sourceWorktreeIds.some(id=>!childIds.has(id))) throw error("CHILD_TARGET_NOT_PARENT");
    } else if(input.sourceWorktreeIds.length!==1 || input.sourceWorktreeIds[0]!==root.binding.worktree_id) throw error("CHILD_TARGET_NOT_PARENT");
    let syncStrategy=input.syncStrategy ?? (scope.action==="sync_main" ? "merge" : "auto");
    if(!["auto","merge","rebase"].includes(syncStrategy)) throw error("INVALID_SYNC_STRATEGY");
    if(isSync && syncStrategy==="auto") {
      // Never automatically rewrite a tracked/published branch.
      const published=await Promise.all((await asyncMap(input.sourceWorktreeIds,async id=>{
        const tree=inspection.worktrees.find(w=>w.worktreeId===id);
        if(!tree?.branchName) throw error("WORKTREE_STATE_CHANGED");
        return Boolean(await this.scalar(tree.path,["for-each-ref","--format=%(upstream)",`refs/heads/${tree.branchName}`]));
      })));
      syncStrategy=published.some(Boolean) ? "merge" : "rebase";
    }
    const reservedWorktreeIds=[...new Set(ids)];
    const dirtySources = inspection.worktrees.filter(tree => tree.dirty === true && input.sourceWorktreeIds.includes(tree.worktreeId));
    if (!isSync) await this.assertIdle(reservedWorktreeIds,true);
    return {taskScope:{...scope,expectedHierarchyRevision:root.task.hierarchy_revision,expectedBindingRevision:root.binding.binding_revision},hierarchyDigest:hierarchyDigest([root.task.id,root.task.hierarchy_revision,root.binding,children]),
      baseHeadOid:inspection.worktrees.find(w=>w.worktreeId===targetId)?.headOid,
      syncStrategy:isSync ? syncStrategy : null,mergeStrategy:"merge",
      reservedWorktreeIds,writeWorktreeIds:isSync ? [...input.sourceWorktreeIds] : [targetId, ...dirtySources.map(tree => tree.worktreeId)]};
  }

  async assertIdle(ids,includeQueued=false) {
    const remaining = ids.filter(id=>!deliveryOwnsWorktree(id));
    if (remaining.length) return this.store.assertWorkerSessionWorktreesIdle(remaining,includeQueued);
  }
  async resolveScopedDelivery(scope) {
    const id=scope.rootWorkerSessionId;
    if (typeof id!=="string" || !id || (Object.hasOwn(scope,"rootLogicalSessionId") && scope.rootLogicalSessionId!==id))
      throw error("TASK_HIERARCHY_CHANGED");
    const root=await this.resolveWorkerSessionDelivery(id,{allowAdoption:false});
    if (root.task.id!==id || scope.expectedBindingRevision!==root.binding.binding_revision)
      throw error("TASK_HIERARCHY_CHANGED");
    // A Session can be frozen or reassigned while the Git inventory is read.
    if (scope.rootLogicalSessionId) {
      const owner = await this.store.getSessionOwnership(id);
      if (!owner?.isCurrentWorker || owner.logicalSessionId !== id || owner.workerSessionId !== id
        || owner.projectId !== root.task.project_id || owner.historicalSessionId !== root.task.legacy_session_id
        || !root.task.legacy_session_id || root.task.transition_state
        || scope.expectedHierarchyRevision!==root.task.hierarchy_revision) throw error("TASK_HIERARCHY_CHANGED");
    }
    return root;
  }
  async assertOperationFresh(plan,jobId) {
    if (isReclamationMerge(plan)) return;
    if(!plan.taskScope) { (await this.store.assertStandaloneWorktreeMutation?.({worktreeIds:plan.items.map(w=>w.worktreeId)}));return; }
    const scope=plan.taskScope,root=await this.resolveScopedDelivery(scope);
    if (plan.operationType !== "sync") await this.assertIdle(plan.reservedWorktreeIds ?? [],(await this.store.getWorktreeIntegrationJob?.(jobId))?.status==="awaiting_confirmation");
    if(root.task.archived || root.task.deletion_status) throw error("TASK_PARENT_UNAVAILABLE");
    if(root.binding.repository_id!==plan.repositoryId) throw error("TASK_PARENT_INVALID");
    const currentChildren=await this.deliveryChildren(root.task.id);
    if(currentChildren.some(child=>child.parent_logical_session_id!==root.task.id || child.project_id!==root.task.project_id)) throw error("TASK_PARENT_INVALID");
    const children=new Set(currentChildren.map(child=>child.worktree_id));
    if(["merge_children","sync_children"].includes(scope.action)
      && plan.sourceWorktreeIds.some(id=>!children.has(id))) throw error("CHILD_TARGET_NOT_PARENT");
    if(["merge_children","sync_children"].includes(scope.action)
      && plan.targetWorktreeId!==root.binding.worktree_id) throw error("CHILD_TARGET_NOT_PARENT");
    if(["promote_parent","sync_main"].includes(scope.action)
      && (root.task.parent_logical_session_id || plan.sourceWorktreeIds.length!==1 || plan.sourceWorktreeIds[0]!==root.binding.worktree_id
        || plan.projectGitBinding && plan.targetWorktreeId !== plan.projectGitBinding.worktreeId)) throw error("CHILD_TARGET_NOT_PARENT");
    return root;
  }

  async decorateInspection(inspection) {
    const data=await this.store.readWorkerSessionHierarchyDecoration(inspection.repositoryId ?? inspection.repository?.id ?? inspection.worktrees[0]?.repositoryId);
    const rows=data.rows;
    const bindings=new Map(rows.map(t=>[t.id,t])),byTree=new Map(rows.map(t=>[t.worktree_id,t]));
    for(const parent of data.parents)bindings.set(parent.id,parent);
    const trees = new Map(inspection.worktrees.map(w=>[w.worktreeId,w]));
    const main = trees.get(inspection.mainWorktreeId) ?? inspection.worktrees.find(w => w.isMain);
    const participation={byParentWorkerSessionId:new Map(data.byParentWorkerSessionId),byWorkerSessionId:new Map(data.byWorkerSessionId)};
    const counts=new Map([...participation.byParentWorkerSessionId].flatMap(([id,children])=>{
      const count=children.filter(child=>child.participates).length;
      return count ? [[id,count]] : [];
    }));
    const deliveryNotices=[...participation.byWorkerSessionId.values()].filter(child=>child.participation==="ignored_failed")
      .map(child=>({workerSessionId:child.id,parentWorkerSessionId:child.parent_logical_session_id,parentWorktreeId:bindings.get(child.parent_logical_session_id)?.worktree_id,
        taskTitle:child.title,reason:"FAILED_TASK_WITHOUT_DELIVERY_RESOURCES"}));
    const result=[];
    for(const tree of inspection.worktrees) {
      const task=byTree.get(tree.worktreeId),parent=task?.parent_logical_session_id ? bindings.get(task.parent_logical_session_id) : null;
      if(!task || (!task.parent_logical_session_id && !counts.has(task.id))) {result.push(tree);continue;}
      if(task.parent_logical_session_id && !parent) {
        // Never present an orphaned child as an independent main-branch flow.
        const unavailable={available:false,reason:"PARENT_WORKTREE_REQUIRED"};
        result.push({...tree,hierarchy:{version:1,role:"child",workerSessionId:task.id,rootWorkerSessionId:task.parent_logical_session_id,parentWorkerSessionId:task.parent_logical_session_id,
          parentWorktreeId:null,hierarchyRevision:0,bindingRevision:0,comparison:{kind:"parent",worktreeId:"",branchName:null,headOid:null,ahead:null,behind:null,merged:null},
          childCount:0,integratedChildCount:null,actions:Object.fromEntries(["createChild","mergeChildren","syncChildren","mergeToParent","syncFromParent","syncFromMain","promoteToMain"].map(name=>[name,unavailable]))}});
        continue;
      }
      const root = parent ?? task;
      const binding = tree.projectGitBinding ?? inspection.projectGitBinding;
      const baseline = parent ? trees.get(parent.worktree_id) : binding ? trees.get(binding.worktreeId) : main;
      let ahead=null,behind=null;
      if(tree.availability==="available" && baseline?.headOid && tree.headOid) {
        const values=await this.git(tree.path,["rev-list","--left-right","--count",`${tree.headOid}...${baseline.headOid}`]).catch(()=>"");
        const match=/^(\d+)\s+(\d+)$/.exec(values.trim());
        if(match) {ahead=Number(match[1]);behind=Number(match[2]);}
      }
      const action=(available,reason=null)=>({available:Boolean(available),reason:available ? null : reason ?? "WORKTREE_UNAVAILABLE"});
      const operable=tree.availability==="available" && !tree.isDetached && baseline?.availability === "available"
        && !tree.isProjectMaintenance && (parent || !binding || binding.status === "ready" && baseline.branchName === binding.branchName)
        && !root.archived && !root.deletion_status
        && (!parent || parent.project_id===task.project_id && task.parent_logical_session_id===parent.id);
      const available=operable && root.lifecycle_state!=="done";
      result.push({...tree,hierarchy:{version:1,role:parent?"child":"parent",workerSessionId:task.id,rootWorkerSessionId:root.id,
        logicalSessionId:task.id,rootLogicalSessionId:root.id,
        parentWorkerSessionId:parent?.id ?? null,parentWorktreeId:parent?.worktree_id ?? null,
        hierarchyRevision:root.hierarchy_revision,bindingRevision:root.binding_revision ?? 0,
        ownHierarchyRevision:task.hierarchy_revision,ownBindingRevision:task.binding_revision ?? 0,
        comparison:{kind:parent?"parent":"main",worktreeId:baseline?.worktreeId ?? "",branchName:baseline?.branchName ?? null,headOid:baseline?.headOid ?? null,ahead,behind,merged:ahead===null?null:ahead===0},
        childCount:counts.get(task.id) ?? 0,integratedChildCount:null,
        actions:{createChild:action(!task.parent_logical_session_id && !task.archived && task.lifecycle_state!=="done"),mergeChildren:action(available && counts.has(task.id)),syncChildren:action(available && counts.has(task.id)),
          mergeToParent:action(parent && available),syncFromParent:action(parent && available),syncFromMain:action(!parent && available),promoteToMain:action(!parent && operable)}}});
    }
    const integratedCounts=new Map();
    for(const tree of result) if(tree.hierarchy?.parentWorkerSessionId && tree.hierarchy.comparison.ahead===0) {
      const id=tree.hierarchy.parentWorkerSessionId;
      integratedCounts.set(id,(integratedCounts.get(id) ?? 0)+1);
    }
    const childStates=new Map();
    for(const tree of result) if(tree.hierarchy?.role==="child") {
      try { tree.hierarchy.changeState=(await this.inspectChildDeliveryChanges(tree.hierarchy.workerSessionId)).changeState; }
      catch { tree.hierarchy.changeState=tree.dirty ? "dirty" : "unavailable"; }
      const parentID=tree.hierarchy.parentWorkerSessionId;
      if(!childStates.has(parentID)) childStates.set(parentID,[]);
      childStates.get(parentID).push(tree.hierarchy.changeState);
    }
    for(const tree of result) if(tree.hierarchy?.childCount>0) {
      tree.hierarchy.integratedChildCount=integratedCounts.get(tree.hierarchy.workerSessionId) ?? 0;
      const states=childStates.get(tree.hierarchy.workerSessionId) ?? [];
      tree.hierarchy.integrationRequirement=states.length!==tree.hierarchy.childCount || states.some(state=>["dirty","unavailable"].includes(state))
        ? "blocked" : states.some(state=>state==="code_changes") ? "required" : "none";
    }
    return {...inspection,deliveryNotices,taskHierarchyCapabilities:{version:1,maxDepth:1,createChild:true,worktreeOperations:true,integrationAcceptance:true},worktrees:result};
  }

  async resolveWorkerSessionDelivery(workerSessionId, { allowAdoption = true } = {}) {
    const candidate = await this.store.readWorkerSessionDeliveryProof(workerSessionId, allowAdoption);
    const { task, binding } = candidate;
    const inventory = await this.store.getGitWorktree(binding.worktree_id, binding.repository_id, { fresh: true });
    if (!inventory || inventory.availability !== "available") throw this.deliveryFailure(task, binding, "WORKTREE_UNAVAILABLE");
    if (task.id !== workerSessionId || binding.worker_session_id && binding.worker_session_id!==workerSessionId
      || inventory.worktreeId !== binding.worktree_id
      || inventory.repositoryId !== binding.repository_id || inventory.isMain || inventory.isDetached
      || candidate.inventory && (candidate.inventory.canonicalPath || candidate.inventory.path) !== (inventory.canonicalPath || inventory.path)) throw this.deliveryFailure(task, binding, "DELIVERY_PROOF_MISMATCH");
    await assertTaskWorktree(this.store, binding.repository_id, inventory, task.project_id);
    if (allowAdoption && !binding.worker_session_id) {
      const adopted = await this.store.resolveWorkerSessionDeliveryProof(workerSessionId, { worktreeId: inventory.worktreeId,
        repositoryId: inventory.repositoryId, startupOperationId: binding.startup_operation_id });
      if (adopted.task.id!==workerSessionId || adopted.binding.worker_session_id!==workerSessionId
        || adopted.binding.worktree_id !== inventory.worktreeId || adopted.binding.repository_id !== inventory.repositoryId)
        throw this.deliveryFailure(task, adopted.binding, "DELIVERY_PROOF_MISMATCH");
      return { ...adopted, inventory };
    }
    return { ...candidate, inventory };
  }

  async validateCreate(taskInput) {
    if (!taskInput?.parentWorkerSessionId) return;
    (await this.store.assertParentForCreate(taskInput));
  }

  async assertClean(inventory) {
    // Readability is independent of dirty state; writes prepare separately.
    await this.assertSnapshotSource(inventory);
  }

  async assertSnapshotSource(inventory) {
    const path = inventory.canonicalPath || inventory.path;
    const repository = (await this.store.getGitRepository(inventory.repositoryId));
    const common = await this.scalar(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (!repository || await realpath(common) !== await realpath(repository.commonGitDirCanonicalPath)) {
      throw error("TASK_DELIVERY_BINDING_CHANGED");
    }
  }


  async assertBaseBinding(task,base) { return (await this.store.assertWorkerSessionStartupBaseBinding(task,base)); }}
