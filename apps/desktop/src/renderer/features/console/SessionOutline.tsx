import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, Clock, MessageCircle, Plus, Pin } from 'lucide-react'
import type { Project, Session } from '../../../bridge/api'
import { Badge, cn, IconButton, relative } from '../../ui/common'
import { chatGroups, outline, previewCount, type ChatBot, type Mode, type Order } from './outline'
import type { MenuPoint } from './SessionMenu'
import { DeviceBadge } from '../../ui/DeviceBadge'
import { ProjectMarkers } from './ProjectMarkers'
import { projectTarget } from './inventory'
import { ProjectGroups } from './ProjectGroups'

function toggle<T>(items: Set<T>, key: T) {
  const next = new Set(items)
  if (items.has(key)) next.delete(key)
  else next.add(key)
  return next
}
const activity: Record<string, string> = {
  working: '执行中', processing: '执行中', cancelled: '已中断', canceled: '已中断', running: '执行中', active: '执行中', waiting: '等待处理', waiting_for_user: '待回复', failed: '失败',
  paused: '暂停', blocked: '受阻', queued: '排队中', starting: '启动中', interrupted: '已中断'
}
const Row = memo(function Row({ row, selected, project, card, choose, depth, expanded, disclose, pinned, menu }: {
  menu: (point: MenuPoint) => void; pinned: boolean
  row: Session; selected: boolean; project?: Project; card?: boolean; choose: (s: Session) => void
  depth: number; expanded?: boolean; disclose: (id: string) => void
}) {
  const discussion = row.sessionKind === 'projectChat'
  const compact = !row.projectId || (discussion && !project)
  const status = row.executionStatus
  const state = row.paused ? '验证暂停' : status && Object.hasOwn(activity, status) ? activity[status] : ''
  const description = [row.device?.name, project?.name, project && projectTarget(project), row.title, row.branch, relative(row.updatedAt)].filter(Boolean).join(' · ')
  return <div className={cn('session-row', compact ? 'compact' : project || card ? 'listed' : 'grouped')}
    style={depth ? { paddingLeft: Math.min(4,depth) * 12 } : undefined}>
    <button className="session-item" aria-pressed={selected} title={description} aria-haspopup={row.summaryOnly ? undefined : 'menu'}
      onContextMenu={row.summaryOnly ? undefined : e => {
        e.preventDefault()
        menu({ session: row, origin: e.currentTarget, x: e.clientX, y: e.clientY })
      }}
      onKeyDown={row.summaryOnly ? undefined : e => {
        if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
          e.preventDefault()
          const { left, bottom } = e.currentTarget.getBoundingClientRect()
          menu({ session: row, origin: e.currentTarget, x: left + 16, y: bottom })
        }
      }} onClick={() => choose(row)}>
      {project && <><Badge project={project} small/><span className="session-context clip">{project.name}</span><ProjectMarkers project={project} device={row.device}/></>}
      {pinned && <Pin size={12} aria-label="已置顶"/>}
      {discussion && <MessageCircle size={13}/>}
      <span className="session-title clip">{row.title}
        {card && (row.branch || row.summary) && <small className="clip">{row.branch || row.summary}</small>}
      </span>
      {!project && !row.projectId && row.device && <ProjectMarkers device={row.device}/>}
      {!!row.scheduled && <Clock size={12} aria-label={'自动化 ' + row.scheduled + ' 项'}/>}
      {row.unread && !selected && <span className="unread" aria-label="未读"/>}
      {row.summaryOnly ? <span className="session-status">只读</span> :
        state ? <span className={cn('session-status', status)}>{state}</span> :
        !compact && <time>{relative(row.updatedAt)}</time>}
    </button>
    {expanded !== undefined && <IconButton className="children-toggle" label={'子会话 · ' + row.title}
      aria-expanded={expanded} onClick={() => disclose(row.id)}><ChevronRight size={13}/></IconButton>}
  </div>
})

export type Reveal = { project?: string; session?: string }
type Props = {
  projects: Project[]; rows: Session[]; mode: Mode; order: Order; archived: boolean
  current?: Session; choose: (row: Session) => void; reveal?: Reveal
  pins: Set<string>; menu: (point: MenuPoint) => void
  bots: ChatBot[]; createChat?: (bot?: ChatBot) => void; createTask?: (p: Project) => void
}
export const SessionOutline = memo(function SessionOutline({ projects, rows, current, archived, mode, order, choose, bots, createChat, createTask, reveal, pins, menu }: Props) {
  const [custom, reorder] = useState<string[]>([])
  const [expanded, expand] = useState(new Set<string>())
  const [all, showAll] = useState(new Set<string>())
  const [openParents, setParents] = useState(new Set<string>())
  const [collapsedBots, collapse] = useState(new Set<string>())
  const [fullBots, showChats] = useState(new Set<string>())
  const root = useRef<HTMLDivElement>(null)
  const model = useMemo(() => outline(projects, rows, order, custom, archived ? undefined : pins), [projects, rows, order, custom, pins, archived])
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
      if ((model.projects.get(project)?.tasks.findIndex(s => s.id === id) ?? -1) >= previewCount)
        showAll(prev => prev.has(project) ? prev : new Set(prev).add(project))
    } else if (current && (changed || requested)) {
      for (const group of chats) {
        const index = group.rows.findIndex(s => s.id === current.id)
        if (index < 0) continue
        collapse(prev => prev.has(group.id) ? toggle(prev, group.id) : prev)
        if (index >= previewCount) showChats(prev => new Set(prev).add(group.id))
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
        pinned={!archived && pins.has(row.id)} menu={menu} expanded={open} disclose={disclose} choose={choose}
        card={mode === 'cards' && row.sessionKind !== 'projectChat' && !!row.projectId}
        project={mode === 'list' && row.projectId ? model.projects.get(row.projectId)?.project : undefined}/>)
      if (open && children) for (let i = children.length - 1; i >= 0; i--) pending.push({ row: children[i], depth: depth + 1 })
    }
    return result
  }
  const { listed } = model
  const groups = archived ? model.groups.filter(group => group.tasks.length || group.discussions.length) : model.groups
  if (archived && !rows.length) return <p className="no-rows">暂无归档会话</p>
  return <div ref={root} className={cn('session-outline', mode === 'cards' && 'cards')}>
    <div className="section-label"><h3>{archived ? '已归档的聊天' : '聊天'}</h3>
      {createChat && <IconButton label="新建聊天" onClick={() => createChat()}><Plus size={14}/></IconButton>}</div>
    {!chats.length && <p className="no-rows">暂无聊天</p>}
    {chats.map(({ id, name, deviceName, rows, bot }) => {
      const open = !collapsedBots.has(id), full = fullBots.has(id)
      return <section key={id}>
        <div className="project-heading bot-heading">
          <button className="bot-name" title={name} aria-expanded={open && !!rows.length} disabled={!rows.length}
            onClick={() => collapse(prev => toggle(prev, id))}>
            <ChevronRight size={13} className="chevron"/><span className="clip">{name}</span>
            {deviceName && bot?.deviceId && <DeviceBadge id={bot.deviceId} icon={bot.deviceIcon} side={16}/>}
            {deviceName && <span className="device-name clip">{deviceName}</span>}
          </button>
          {bot && createChat && <IconButton label={'与「' + name + '」新建聊天'} onClick={() => createChat(bot)}>
            <Plus size={14}/>
          </IconButton>}
        </div>
        {open && renderRows(full ? rows : rows.slice(0, previewCount))}
        {open && rows.length > previewCount && <button className="reveal" onClick={() => showChats(prev => toggle(prev, id))}>
          {full ? '收起' : '展示更多'}
        </button>}
      </section>
    })}
    <div className="section-label"><h3>{archived ? '已归档的项目会话' : '项目'}</h3></div>
    {mode === 'cards' ? groups.map(({ project, discussions, tasks }) =>
      <section key={project.id} className="project-card" data-project={project.id}>
        <div className="project-heading">
          <Badge project={project}/><strong className="clip">{project.name}</strong>
          <ProjectMarkers project={project}/>
          {createTask && known.has(project.id) && <IconButton label={'在「' + project.name + '」中新建会话'} onClick={() => createTask(project)}>
            <Plus size={14}/>
          </IconButton>}
        </div>
        {renderRows(discussions)}
        <div className="task-grid">{tasks.map(task =>
          <div key={task.id}>{renderRows([task])}</div>)}</div>
        {!tasks.length && !discussions.length && <p className="no-rows">暂无会话</p>}
      </section>) : mode === 'list' ? (listed.length ? renderRows(listed) : <p className="no-rows">暂无项目会话</p>) :
      <ProjectGroups items={groups} expanded={expanded} toggle={key => expand(prev => toggle(prev,key))}
        known={known} reorder={order === 'standard' && !archived ? reorder : undefined} create={createTask}
        render={({ project, tasks, discussions }) => {
          const limited = !archived && !all.has(project.id) && tasks.length > previewCount
          return <>
            {renderRows(discussions)}
            {renderRows(limited ? tasks.slice(0,previewCount) : tasks)}
            {!tasks.length && !discussions.length && <p className="no-rows">暂无会话</p>}
            {limited && <button className="reveal" onClick={() => showAll(new Set(all).add(project.id))}>
              展开其余 {tasks.length - previewCount} 个会话
            </button>}
          </>
        }}/>}
  </div>
})
