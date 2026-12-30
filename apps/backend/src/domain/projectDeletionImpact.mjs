import { createHash } from "node:crypto";

// Only counts and an opaque comparison value cross the device boundary.
export function projectDeletionImpact(project, tasks) {
  const members = tasks.map(t => [t.id, t.legacy_session_id, t.title, t.archived, t.updated_at,
    t.routing_version, t.lifecycle_state, t.deletion_status, t.active_workspace_id])
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const stamp = createHash("sha256").update(JSON.stringify([project.id, project.name, project.updatedAt,
    project.workspaceId, project.status, project.maintenanceBranch, members])).digest("hex");
  return { stamp, tasks: tasks.length, archived: tasks.filter(t => t.archived).length };
}
