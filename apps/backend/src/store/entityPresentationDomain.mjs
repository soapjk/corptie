import { isMainThread } from "node:worker_threads";
import { presentTaskAcceptance } from "../application/taskAcceptance.mjs";
import { readTaskHierarchyPage } from "../application/taskHierarchyService.mjs";

export function createEntityPresentationDomain(store) {
  if (isMainThread) throw new Error("Entity snapshots require a database Worker.");
  function present(task, hierarchy, includeOrigin) {
    const summary = hierarchy.get(task.id);
    return { ...presentTaskAcceptance(task, { hierarchy: summary,
      coordinationDispatches: task.coordination_enabled === 1 || summary?.childCount > 0
        ? store.listTaskCoordinationDispatches(task.id) : [],
      hasPendingScheduledWake: store.hasPendingScheduledWakeForTask(task.id) }),
      ...(includeOrigin ? { creationOrigin: store.getTaskCreationOrigin(task.id) } : {}) };
  }
  return {
    readEntityTaskPresentation(taskId, { includeOrigin = true } = {}) {
      const task = store.getTask(taskId);
      if (!task) throw Object.assign(new Error("Task not found."), { code: "TASK_NOT_FOUND", statusCode: 404 });
      return present(task, store.hierarchySummaries([task.id]), includeOrigin);
    },
    readEntityTaskPage(input = {}) {
      const page = store.listTaskPage(input);
      const hierarchy = store.hierarchySummaries(page.items.map(task => task.id));
      return { ...page, items: page.items.map(task => present(task, hierarchy, true)) };
    },
    readEntityTaskHierarchyPage(projectId, queryEntries) {
      return readTaskHierarchyPage(store, projectId, new URLSearchParams(queryEntries));
    },
    readMissingRegistrySkills(ids) {
      if (!Array.isArray(ids) || ids.length > 500) throw Object.assign(new Error("Invalid Skill list."), { code: "SKILL_LIST_INVALID", statusCode: 400 });
      return ids.filter(id => !store.getRegistrySkill(id));
    }
  };
}
