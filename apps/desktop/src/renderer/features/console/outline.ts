import { uiText } from '../../../bridge/locale'
import type { Project, Session } from '../../../bridge/api'
import { rawID, scoped, scopeOf } from '../../../bridge/devices'

export type Order = 'standard' | 'updated' | 'name'
export type Mode = 'groups' | 'list' | 'cards'
export type ChatBot = { avatarReference?:string; id: string; name: string; deviceName?: string; deviceId?: string; deviceIcon?: string }
export function chatGroups(chats: Session[], bots: ChatBot[], archived: boolean) {
  const available = new Map(bots.map(bot => [bot.id, bot]))
  const groups = new Map<string, { id: string; name: string; deviceName?: string; bot?: ChatBot; rows: Session[] }>()
  for (const chat of chats) {
    const id = chat.roleId || scoped(scopeOf(chat.id), '')
    let group = groups.get(id)
    if (!group) {
      const bot = available.get(id)
      group = { id, name: bot?.name ?? (chat.roleId ? rawID(chat.roleId) : uiText('未绑定 BOT', "Unassigned BOT")),
        deviceName: chat.device?.name, bot, rows: [] }
      groups.set(id, group)
    }
    group.rows.push(chat)
  }
  if (!archived) for (const bot of bots) {
    if (!groups.has(bot.id)) groups.set(bot.id, { ...bot, bot, rows: [] })
  }
  return Array.from(groups.values())
}
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
function sorted<T extends { id: string }>(rows: T[], order: Order, title: (row: T) => string, time: (row: T) => string | undefined) {
  if (order === 'standard') return rows
  return [...rows].sort((a,b) => {
    if (order === 'name') return collator.compare(title(a), title(b))
    const left = time(a) ?? '', right = time(b) ?? ''
    // Preserve device order until the inventory has supplied a timestamp.
    if (!left && !right) return 0
    return right.localeCompare(left) || a.id.localeCompare(b.id)
  })
}
const sessionsBy = (rows: Session[], order: Order) => sorted(rows, order, s => s.title, s => s.sortAt)

export type Group = { project: Project; unread?: boolean; discussions: Session[]; tasks: Session[] }
export function outline(projectList: Project[], sessions: Session[], order: Order, custom: string[], pins?: Set<string>) {
  const prioritize = (items: Session[]) => pins?.size ?
    [...items.filter(row => pins.has(row.id)), ...items.filter(row => !pins.has(row.id))] : items
  const projects = new Map<string, Group>()
  const chats: Session[] = []
  const tasks: Session[] = []
  for (const project of projectList) projects.set(project.id, { project, discussions: [], tasks: [] })
  for (const row of sessions) {
    if (!row.projectId) {
      chats.push(row)
      continue
    }
    // Session and project inventories are paged independently. Don't drop a
    // session or infer a creation permission when its project hasn't arrived.
    if (!projects.has(row.projectId)) {
      projects.set(row.projectId, { project: { id: row.projectId, name: uiText('项目', "Project"), device: row.device, canCreate: false }, discussions: [], tasks: [] })
    }
    const group = projects.get(row.projectId)!
    if (row.unread) group.unread = true
    if (row.sessionKind === 'projectChat') group.discussions.push(row)
    else tasks.push(row)
  }
  const byLogical = new Map<string, Session>()
  for (const row of tasks) {
    if (row.sessionPurpose !== 'coordinationShadow' && !row.shadowOwnerSessionId)
      byLogical.set(row.logicalSessionId || row.workerSessionId || row.id, row)
  }
  const children = new Map<string, Session[]>()
  const parents = new Map<string, string>()
  const roots: Session[] = []
  for (const row of prioritize(sessionsBy(tasks, order))) {
    const parentId = row.shadowOwnerSessionId ?? (row.sessionPurpose === 'coordinationShadow'
      ? row.workerSessionId : row.parentLogicalSessionId)
    const parent = parentId && byLogical.get(parentId)
    if (parent && parent.projectId === row.projectId && parent.id !== row.id) {
      let valid = true
      // Guard against malformed cyclic parent references.
      for (let id: string | undefined = parent.id; id; id = parents.get(id)) {
        if (id === row.id) { valid = false; break }
      }
      if (valid) {
        parents.set(row.id, parent.id)
        const siblings = children.get(parent.id) ?? []
        siblings.push(row)
        children.set(parent.id, siblings)
        continue
      }
    }
    roots.push(row)
    projects.get(row.projectId!)!.tasks.push(row)
  }
  const rank = new Map(custom.map((id,i) => [id, i]))
  const items = [...projects.values()].map(g => g.project)
  if (order === 'standard' && custom.length) items.sort((a,b) =>
    (rank.get(a.id) ?? custom.length) - (rank.get(b.id) ?? custom.length))
  const groups = sorted(items, order, p => p.name, p => p.updatedAt).map(p => projects.get(p.id)!)
  const listed = sessionsBy([...groups.flatMap(g => g.discussions), ...roots], order)
  return { groups, chats: prioritize(sessionsBy(chats, order === 'name' ? order : 'updated')), listed: prioritize(listed), projects, children, parents }
}
