import type { Hit, Project, Session } from '../../../bridge/api'
import { scoped, type Device } from '../../../bridge/devices'

export function titleDevice(d: Device) {
  return d.demo ? undefined : { id: d.id, name: d.name, icon: d.deviceIcon }
}
export function projectTarget(project: Project) {
  return project.maintenanceBranchIsMain ? undefined : project.maintenanceBranch || undefined
}
export function projectRow(d: Device, row: Project): Project {
  return { ...row, id: scoped(d.scope, row.id), device: titleDevice(d), canCreate: d.tasks }
}
export function sessionRow(d: Device, row: Session, archived = false): Session {
  const key = (value?: string | null) => value ? scoped(d.scope, value) : undefined
  return { ...row, id: scoped(d.scope, row.id), projectId: key(row.projectId), workerSessionId: key(row.workerSessionId),
    logicalSessionId: key(row.logicalSessionId), parentLogicalSessionId: key(row.parentLogicalSessionId),
    shadowOwnerSessionId: key(row.shadowOwnerSessionId), roleId: key(row.roleId),
    device: titleDevice(d), summaryOnly: row.deletionStatus === 'delete_failed' || !!d.readOnly || d.messages === false }
}
export function searchRow(d: Device, row: Hit): Hit {
  const project = row.kind === 'project' || row.kind === 'work'
  return { ...row, id: scoped(d.scope, row.id), kind: project ? 'project' : row.kind,
    projectId: row.projectId || project ? scoped(d.scope, row.projectId || row.resourceId) : undefined,
    sessionId: row.sessionId ? scoped(d.scope, row.sessionId) : undefined }
}
export function combine<T extends { id: string }>(prior: T[], next: T[]) {
  const rows = new Map(prior.map(row => [row.id, row]))
  for (const row of next) rows.set(row.id, row)
  return [...rows.values()]
}
