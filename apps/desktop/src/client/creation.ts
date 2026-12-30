import type { Catalog, Project } from '../bridge/api'
import { rawID, scopeOf } from '../bridge/devices'

// Project and menu IDs are scoped. Only the requested role inside a target
// uses a server ID. The target scope identifies a single authorization grant.
export type Creation = { parent?:{id:string;title:string};scope: string; project?: Project; roleId?: string; awaitingProject?: boolean; pickedInChat?: boolean }

export function chooseHost(current: Creation, scope: string): Creation {
  if (scope === current.scope) return current
  return current.project || current.awaitingProject ? { scope, awaitingProject: true } : { scope }
}
export function chooseRole(current: Creation, id: string): Creation {
  const next = chooseHost(current, scopeOf(id))
  if (!next.project && !next.awaitingProject) return { ...next, roleId: rawID(id), pickedInChat: true }
  return { ...next, roleId: rawID(id) }
}
export function chooseProject(current: Creation, project?: Project): Creation {
  if (!project) return { scope: current.scope, roleId: current.roleId }
  const scope = scopeOf(project.id)
  if (current.project?.id === project.id) return current
  return scope === current.scope && (current.awaitingProject || current.pickedInChat)
    ? { scope, project, roleId: current.roleId } : { scope, project }
}
export function resolveRole(current: Creation, catalog?: Catalog | null) {
  if (current.awaitingProject || (current.project && scopeOf(current.project.id) !== current.scope)) return
  const requested = current.roleId ?? catalog?.defaultRoleId
  return catalog?.agents.find(a => a.id === requested)?.id
}
