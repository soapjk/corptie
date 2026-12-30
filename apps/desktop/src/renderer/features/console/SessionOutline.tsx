import { uiText } from '../../../bridge/locale'
import { roleAvatar } from '../../../bridge/roleAvatar'
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, Clock, FolderPlus, MessageCircle, Plus, Pin } from 'lucide-react'
import type { Project, Session } from '../../../bridge/api'
import { Avatar, Badge, cn, IconButton, relative } from '../../ui/common'
import { chatGroups, outline, type ChatBot, type Mode, type Order } from './outline'
import { menuTrigger, type MenuPoint } from './SessionMenu'
import { DeviceBadge } from '../../ui/DeviceBadge'
import { ProjectMarkers } from './ProjectMarkers'
import { projectTarget } from './inventory'
import { ProjectCanvas } from './ProjectCanvas'
import { ProjectGroups } from './ProjectGroups'

function toggle<T>(items: Set<T>, key: T) {
  const next = new Set(items)
  if (items.has(key)) next.delete(key)
  else next.add(key)
  return next
}
const activity: Record<string, string> = {
  working: uiText('执行中', "Running"), processing: uiText('执行中', "Running"), cancelled: uiText('已中断', "Interrupted"), canceled: uiText('已中断', "Interrupted"), running: uiText('执行中', "Running"), active: uiText('执行中', "Running"), waiting: uiText('等待处理', "Awaiting Processing"), waiting_for_user: uiText('待回复', "Awaiting reply"), failed: uiText('失败', "Failed"),
  idle: uiText('空闲', "Idle"), completed: uiText('已完成', "Completed"), paused: uiText('暂停', "Pause"), blocked: uiText('受阻', "Blocked"), queued: uiText('排队中', "Queued"), starting: uiText('启动中', "Starting"), interrupted: uiText('已中断', "Interrupted")
}
const Row = memo(function Row({ row, selected, project, card, role, choose, depth, expanded, disclose, pinned, menu }: {
  menu: (point: MenuPoint) => void; pinned: boolean
  row: Session; selected: boolean; project?: Project; card?: boolean; role?: ChatBot; choose: (s: Session) => void
  depth: number; expanded?: boolean; disclose: (id: string) => void
}) {
  const discussion = row.sessionKind === 'projectChat'
  const compact = !row.projectId || (discussion && !project)
  const status = row.executionStatus
  const state = row.paused ? uiText('验证暂停', "Verification paused") : status && Object.hasOwn(activity, status) ? activity[status] : ''
  const description = [row.device?.name, project?.name, project && projectTarget(project), row.title, row.branch, relative(row.updatedAt)].filter(Boolean).join(' · ')
  return <div className={cn('session-row', compact ? 'compact' : project || card ? 'listed' : 'grouped')}
    data-child={depth > 0 || undefined} style={depth ? { paddingLeft: Math.min(4,depth) * 12 } : undefined}>
    <button className="session-item" aria-pressed={selected} title={description} {...menuTrigger(row,menu)} onClick={() => choose(row)}>
      <span className="session-line">
        {pinned && <Pin size={12} aria-label={uiText("已置顶", "Pinned")}/>}
        {discussion && <MessageCircle size={13}/>}
        <span className="session-title clip">{row.title}</span>
        {row.updatedAt && <time dateTime={row.updatedAt}>{relative(row.updatedAt)}</time>}
      </span>
      <span className="session-line session-meta">
        {row.unread && !selected && <span className="unread" aria-label={uiText("未读", "Unread")}/>}
        {row.summaryOnly ? <span className="session-status">{row.deletionStatus === 'delete_failed' ? uiText("删除失败", "Deletion failed") : uiText("只读" , "Read Only")}</span> :
          state && <span className={cn('session-status', status)}>{state}</span>}
        {row.sessionPurpose === 'coordinationShadow' && <span className="session-status">{uiText("影子会话", "Shadow session")}</span>}
        {!!row.scheduled && <Clock size={12} aria-label={uiText('自动化 ', "Automation ") + row.scheduled + uiText(' 项', " items")}/>}
        {project && <><Badge project={project} small/><span className="session-context clip">{project.name}</span>
          <ProjectMarkers project={project} device={row.device}/></>}
        {!project && !row.projectId && row.device && <ProjectMarkers device={row.device}/>}
        <span className="clip session-summary">{row.summary || row.branch}</span>
        {role && <span className="badge small" title={role.name}><Avatar seed={role.id} name={role.name} url={roleAvatar(role.avatarReference)}/></span>}
      </span>
    </button>
    {expanded !== undefined && <IconButton className="children-toggle" label={uiText('子会话 · ', "Child session · ") + row.title}
      aria-expanded={expanded} onClick={() => disclose(row.id)}><ChevronRight size={13}/></IconButton>}
  </div>
})

export type Reveal = { project?: string; session?: string }
type Props = {
  projects: Project[]; rows: Session[]; mode: Mode; order: Order; archived: boolean
  current?: Session; choose: (row: Session) => void; reveal?: Reveal
  pins: Set<string>; menu: (point: MenuPoint) => void
  bots: ChatBot[]; createProject?: () => void; createChat?: (bot?: ChatBot) => void; createTask?: (p: Project) => void
}
export const SessionOutline = memo(function SessionOutline({ projects, rows, current, archived, mode, order, choose, bots, createProject, createChat, createTask, reveal, pins, menu }: Props) {
  const [custom, reorder] = useState<string[]>([])
  const [expanded, expand] = useState(new Set<string>())
  const [openParents, setParents] = useState(new Set<string>())
  const [showBots, toggleBots] = useState(true)
  const [collapsedBots, collapse] = useState(new Set<string>())
  const root = useRef<HTMLDivElement>(null)
  const model = useMemo(() => outline(projects, rows, order, custom, archived ? undefined : pins), [projects, rows, order, custom, pins, archived])
  const roles = useMemo(() => new Map(bots.map(bot => [bot.id, bot])), [bots])
  const chats = useMemo(() => chatGroups(model.chats, bots, archived), [model.chats, bots, archived])
  const known = useMemo(() => new Set(projects.filter(p => p.canCreate !== false).map(p => p.id)), [projects])
  const focus = useRef<Reveal | undefined>(undefined)
  const previousSelection = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    const requested = reveal && focus.current !== reveal ? reveal : undefined
    focus.current = reveal
    const project = requested?.project || current?.projectId
    const changed = previousSelection.current !== current?.id
    previousSelection.current = current?.id
    if (project) {
      if (changed || requested) expand(prev => prev.has(project) ? prev : new Set(prev).add(project))
      let id = current?.id
      const path = new Set<string>()
      while (id && model.parents.has(id)) { id = model.parents.get(id)!; path.add(id) }
      if (path.size && (changed || requested)) setParents(prev => new Set([...prev, ...path]))
    } else if (current && (changed || requested)) {
      toggleBots(true)
      for (const group of chats) {
        const index = group.rows.findIndex(s => s.id === current.id)
        if (index < 0) continue
        collapse(prev => prev.has(group.id) ? toggle(prev, group.id) : prev)
        break
      }
    }
    if (!requested) return
    const frame = requestAnimationFrame(() => {
      const el = requested.session ? root.current?.querySelector('.session-item[aria-pressed=true]') :
        Array.from(root.current?.querySelectorAll<HTMLElement>('[data-project]') ?? []).find(g => g.dataset.project === project)?.firstElementChild
      el?.scrollIntoView({ block: 'nearest' })
    })
    return () => cancelAnimationFrame(frame)
  }, [current?.id, current?.projectId, mode, model, reveal, chats])
  const disclose = useCallback((id: string) => setParents(prev => toggle(prev, id)), [])
  function renderRows(items: Session[]) {
    const result = []
    const pending = items.map(row => ({ row, depth: 0 })).reverse()
    while (pending.length) {
      const { row, depth } = pending.pop()!
      const children = model.children.get(row.id)
      const open = children && openParents.has(row.id)
      result.push(<Row key={row.id} row={row} selected={row.id === current?.id} depth={depth}
        role={row.roleId ? roles.get(row.roleId) : undefined} pinned={!archived && pins.has(row.id)} menu={menu} expanded={open} disclose={disclose} choose={choose}
        card={mode === 'cards' && row.sessionKind !== 'projectChat' && !!row.projectId}
        project={mode === 'list' && row.projectId ? model.projects.get(row.projectId)?.project : undefined}/>)
      if (open && children) for (let i = children.length - 1; i >= 0; i--) pending.push({ row: children[i], depth: depth + 1 })
    }
    return result
  }
  const { listed } = model
  const groups = archived ? model.groups.filter(group => group.tasks.length || group.discussions.length) : model.groups
  if (archived && !rows.length) return <p className="no-rows">{uiText("暂无归档会话", "No archived sessions")}</p>
  return <div ref={root} className={cn('session-outline', mode === 'cards' && 'cards')}>
    <div className="section-label">
      <h3><button className="bots-toggle" aria-expanded={showBots} onClick={() => toggleBots(!showBots)}>
        {archived ? uiText('已归档的聊天', "Archived chats") : 'BOT'}<ChevronRight className="chevron" size={12}/>
      </button></h3>
      {createChat && <IconButton label={uiText("新建聊天", "New chat")} onClick={() => createChat()}><Plus size={14}/></IconButton>}</div>
    {showBots && !chats.length && <p className="no-rows">{uiText("暂无聊天", "No chats")}</p>}
    {showBots && chats.map(({ id, name, deviceName, rows, bot }) => {
      const open = !collapsedBots.has(id)
      return <section key={id}>
        <div className="project-heading bot-heading">
          <button className="bot-name" title={name} aria-expanded={open && !!rows.length} disabled={!rows.length}
            onClick={() => collapse(prev => toggle(prev, id))}>
            <span aria-hidden="true" className="badge"><Avatar seed={id} name={name} url={roleAvatar(bot?.avatarReference)}/></span>
            <span className="clip">{name}</span><ChevronRight size={12} className="chevron"/>
            {deviceName && bot?.deviceId && <DeviceBadge id={bot.deviceId} icon={bot.deviceIcon} side={16}/>}
            {deviceName && <span className="device-name clip">{deviceName}</span>}
          </button>
          {bot && createChat && <IconButton label={uiText('与「', "New chat with 「") + name + uiText('」新建聊天', "」")} onClick={() => createChat(bot)}>
            <Plus size={14}/>
          </IconButton>}
        </div>
        {open && renderRows(rows)}
      </section>
    })}
    <div className="section-label projects-label"><h3>{archived ? uiText('已归档的项目会话', "Archived project sessions") : uiText('项目', "Project")}</h3>
      {createProject && <IconButton label={uiText("新建项目", "New Project")} onClick={createProject}><FolderPlus size={16}/></IconButton>}
    </div>
    {mode === 'cards' ? <ProjectCanvas key={String(archived)} archived={archived} current={current?.projectId} reveal={reveal}
      groups={groups} known={known} create={createTask} render={({discussions,tasks}) => <>
        {renderRows(discussions)}
        <div className="task-grid">{tasks.map(task =>
          <div key={task.id}>{renderRows([task])}</div>)}</div>
        {!tasks.length && !discussions.length && <p className="no-rows">{uiText("暂无会话", "No Sessions")}</p>}
      </>}/> : mode === 'list' ? (listed.length ? renderRows(listed) : <p className="no-rows">{uiText("暂无项目会话", "No project sessions")}</p>) :
      <ProjectGroups items={groups} expanded={expanded} toggle={key => expand(prev => toggle(prev,key))}
        known={known} reorder={order === 'standard' && !archived ? reorder : undefined} create={createTask}
        render={({ tasks, discussions }) => <>
          {renderRows(discussions)}
          {renderRows(tasks)}
          {!tasks.length && !discussions.length && <p className="no-rows">{uiText("暂无会话", "No Sessions")}</p>}
        </>}/>}
  </div>
})
