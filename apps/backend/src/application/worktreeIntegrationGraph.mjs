import { TaskIntegrationAcceptanceService } from "./taskIntegrationAcceptanceService.mjs";
import { realpath } from "node:fs/promises";

const fail = (code, message) => Object.assign(new Error(message), { code, statusCode: 409 });

// Exact-path tracking consent follows only the reviewed, forward execution
// edges. This never expands to arbitrary worktrees or another repository.
export async function integrationTrackingTargets(job, sourcePath) {
  const graph = job?.details?.plan?.orchestration;
  const state = job?.details?.graphExecution;
  const items = state?.reviewedItems ?? [];
  if (!graph) return [];
  const paths = await Promise.all(items.map(item => realpath(item.path).catch(() => null)));
  const canonicalSource = await realpath(sourcePath);
  const source = items.find((item, index) => paths[index] === canonicalSource);
  if (!source) return [];
  const reachable = new Set([source.worktreeId]);
  for (const step of graph.steps.slice(state.phase === "committing" ? 0 : state.index)) {
    if (step.sourceWorktreeIds.some(id => reachable.has(id))) reachable.add(step.targetWorktreeId);
  }
  return items.flatMap((item, index) => reachable.has(item.worktreeId) && paths[index] && paths[index] !== canonicalSource ? [paths[index]] : []);
}

// A server-built, reviewed dependency graph. Never accept scopes/steps supplied
// by a client. Execution reuses the existing single-Job Git/conflict machinery.
export class WorktreeIntegrationGraph {
  constructor({ store, hierarchy }) {
    this.store = store;
    this.hierarchy = hierarchy;
    this.acceptance = new TaskIntegrationAcceptanceService({ store });
  }

  async build(inspection, requestedIds, {onNotice=()=>{}, targetWorktreeId=inspection.mainWorktreeId}={}) {
    const decorated = await this.hierarchy.decorateInspection(inspection);
    const byId = new Map(decorated.worktrees.map(tree => [tree.worktreeId, tree]));
    const main = byId.get(targetWorktreeId);
    if (!main || !main.branchName || main.isDetached || main.availability !== "available") throw fail("WORKTREE_NOT_FOUND", "Choose an available target Worktree with a local branch.");
    const requested = [...new Set(requestedIds)].sort();
    const included = new Set();
    const groups = new Map();
    let projectId=inspection.projectGitBinding?.projectId;
    const directSources = [];
    const ensureGroup = async workerSessionId => {
      if(groups.has(workerSessionId)) return groups.get(workerSessionId);
      const root=(await this.hierarchy.resolveWorkerSessionDelivery(workerSessionId,{allowAdoption:false}));
      projectId ??= root.task.project_id;
      if(root.task.project_id!==projectId || root.task.archived || root.task.deletion_status || root.binding.repository_id!==inspection.repositoryId)
        throw fail("TASK_PARENT_INVALID","The Task delivery is unavailable in this repository.");
      const parent=byId.get(root.binding.worktree_id);
      if(!parent) throw fail("WORKTREE_NOT_FOUND","The Task Worktree is unavailable.");
      const group={rootWorkerSessionId:root.task.id,parentWorktreeId:parent.worktreeId,childWorktreeIds:[],
        scope:{version:1,rootWorkerSessionId:root.task.id,expectedHierarchyRevision:root.task.hierarchy_revision,
          expectedBindingRevision:root.binding.binding_revision},
        bindings:[{workerSessionId:root.task.id,worktreeId:root.binding.worktree_id,bindingRevision:root.binding.binding_revision,
          parentWorkerSessionId:root.task.parent_logical_session_id ?? null}]};
      groups.set(workerSessionId,group);included.add(parent.worktreeId);return group;
    };
    for(const id of requested) {
      const tree=byId.get(id);
      if(!tree || tree.worktreeId === targetWorktreeId) throw fail("WORKTREE_NOT_FOUND",`Invalid source Worktree: ${id}.`);
      included.add(id);
      if(!tree.hierarchy) {directSources.push(id);continue;}
      let delivery=(await this.hierarchy.resolveWorkerSessionDelivery(tree.hierarchy.workerSessionId,{allowAdoption:false}));
      const seen=new Set();
      while(delivery.binding.worktree_id !== targetWorktreeId && delivery.task.parent_logical_session_id) {
        if(seen.has(delivery.task.id)) throw fail("TASK_PARENT_INVALID","Cyclic Task hierarchy.");
        seen.add(delivery.task.id);
        const group=await ensureGroup(delivery.task.parent_logical_session_id);
        if (delivery.task.project_id!==projectId || delivery.binding.repository_id!==inspection.repositoryId
          || delivery.binding.worktree_id===group.parentWorktreeId) throw fail("TASK_PARENT_INVALID","Invalid child delivery binding.");
        if(!group.childWorktreeIds.includes(delivery.binding.worktree_id)) {
          group.childWorktreeIds.push(delivery.binding.worktree_id);
          group.bindings.push({workerSessionId:delivery.task.id,worktreeId:delivery.binding.worktree_id,
            bindingRevision:delivery.binding.binding_revision,parentWorkerSessionId:delivery.task.parent_logical_session_id});
        }
        delivery=(await this.hierarchy.resolveWorkerSessionDelivery(delivery.task.parent_logical_session_id,{allowAdoption:false}));
      }
      if (delivery.binding.worktree_id !== targetWorktreeId) await ensureGroup(delivery.task.id);
    }
    const steps = [];
    const add = step => steps.push({ id: `step:${steps.length + 1}`, dependsOn: steps.at(-1)?.id ?? null,
      sourceBranchNames: step.sourceWorktreeIds.map(id => byId.get(id)?.branchName ?? id),
      targetBranchName: byId.get(step.targetWorktreeId)?.branchName ?? step.targetWorktreeId, ...step });
    const ordered=await this.store.readWorkerSessionIntegrationGroupOrder([...groups.values()]);
    const roots = [];
    for(const group of ordered) {
      if(group.childWorktreeIds.length) add({kind:"merge_children",rootWorkerSessionId:group.rootWorkerSessionId,
        sourceWorktreeIds:group.childWorktreeIds,targetWorktreeId:group.parentWorktreeId});
      // Children must traverse their immediate parents. All ready roots share
      // one destination and never need a reverse merge from that destination.
      if(group.parentWorktreeId !== targetWorktreeId && !group.bindings[0].parentWorkerSessionId) {
        roots.push(group.parentWorktreeId);
      }
    }
    if (roots.length || directSources.length) add({ kind: "merge", sourceWorktreeIds: [...roots, ...directSources], targetWorktreeId: main.worktreeId });
    included.delete(targetWorktreeId);
    for(const notice of decorated.deliveryNotices ?? []) if(included.has(notice.parentWorktreeId)) onNotice(notice);
    return { version: 1, mainWorktreeId: main.worktreeId, requestedWorktreeIds: requested, includedWorktreeIds: [...included].sort(),
      addedWorktreeIds: [...included].filter(id => !requested.includes(id)).sort(),
      groups: [...groups.values()], steps };
  }

  async assertFresh(graph) {return (await this.store.assertWorkerSessionIntegrationGraphFresh(graph));}

  async acceptanceStatus(step, jobId) {
    return this.acceptance.readStatus(step.rootWorkerSessionId, { ownJobId: jobId });
  }
}
