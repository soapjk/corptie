import { childCreationForbidden } from "../domain/sessionAuthorization.mjs";
const childManagementTools = new Set([
  "corptie_collaboration_tasks_create",
  "corptie_collaboration_tasks_create_batch"
]);

export function childManagementDenial(task) {
  return childCreationForbidden(task) ? { code: "CHILD_TASK_MANAGEMENT_FORBIDDEN",
    reason: "子任务不能创建 Corptie 子任务，请由顶层任务派发。" } : null;
}

export function assertChildManagementAllowed(task) {
  const denial = childManagementDenial(task);
  if (denial) throw Object.assign(new Error(denial.reason), { code: denial.code, statusCode: 403 });
}

// Channel communication is authenticated by exact Session endpoints. It must
// not inherit the Project/Task constraints of Task lifecycle operations.
export function authorizeCollaborationTool({ tool, metadata } = {}) {
  // Tool visibility is Session-wide. The service validates the concrete Project,
  // Task, endpoint and operation scope at execution time.
  return Boolean(metadata?.sessionId) && !(childCreationForbidden({parent_task_id:metadata.parentTaskId}) && childManagementTools.has(tool));
}
