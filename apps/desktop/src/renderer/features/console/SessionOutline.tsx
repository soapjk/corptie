import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, GitBranch, MessageCircle, Plus, Pin } from 'lucide-react'
import type { Project, Session } from '../../../bridge/api'
import { cn, IconButton, relative } from '../../ui/common'
import { outline, previewCount, type Mode, type Order } from './outline'
import type { MenuPoint } from './SessionMenu'
import { ProjectGroups } from './ProjectGroups'

function toggle<T>(items: Set<T>, key: T) {
  const next = new Set(items)
  if (items.has(key)) next.delete(key)
  else next.add(key)
  return next
}
const Row = memo(function Row({ row, selected, project, choose, depth, expanded, disclose, pinned, menu }: {
  menu: (point: MenuPoint) => void; pinned: boolean
  row: Session; selected: boolean; project?: string; choose: (s: Session) => void
  depth: number; expanded?: boolean; disclose: (id: string) => void
}) {
  const discussion = row.sessionKind === 'projectChat'
  const compact = !row.projectId || (discussion && !project)
  const status = row.executionStatus
  const state = status === 'running' ? '执行中' : status === 'waiting' ? '等待处理' : status === 'failed' ? '失败' : ''
  return <div className={cn('session-row', compact ? 'compact' : project ? 'listed' : 'grouped')}
    style={depth ? { paddingLeft: Math.min(4,depth) * 12 } : undefined}>
    <button className="session-item" aria-pressed={selected} title={row.title} aria-haspopup="menu"
      onContextMenu={e => {
        e.preventDefault()
        menu({ session: row, origin: e.currentTarget, x: e.clientX, y: e.clientY })
      }}
      onKeyDown={e => {
        if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
          e.preventDefault()
          const { left, bottom } = e.currentTarget.getBoundingClientRect()
          menu({ session: row, origin: e.currentTarget, x: left + 16, y: bottom })
        }
      }} onClick={() => choose(row)}>
      {project && <span className="session-context clip">{project}</span>}
      <span className="session-title">
        {pinned && <Pin size={12} aria-label="已置顶"/>}
        {discussion && <MessageCircle size={13}/>}
        <span className="clip">{row.title}</span>
        {state && <span className={cn('session-status', status)}>{state}</span>}
      </span>
      {!compact && !project && <span className="session-context">
        {row.branch && <><GitBranch size={11}/><span className="clip">{row.branch}</span></>}
        <time>{relative(row.updatedAt)}</time>
      </span>}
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
  createChat?: () => void; createTask?: (p: Project) => void
}
export function SessionOutline({ projects, rows, current, archived, mode, order, choose, createChat, createTask, reveal, pins, menu }: Props) {
  const [custom, reorder] = useState<string[]>([])
  const [expanded, expand] = useState(new Set<string>())
  const [all, showAll] = useState(new Set<string>())
  const [openParents, setParents] = useState(new Set<string>())
  const [allChats, showChats] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const model = useMemo(() => outline(projects, rows, order, custom, archived ? undefined : pins), [projects, rows, order, custom, pins, archived])
  const known = useMemo(() => new Set(projects.map(p => p.id)), [projects])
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
    } else if (model.chats.findIndex(s => s.id === current?.id) >= previewCount) showChats(true)
    if (!requested) return
    const frame = requestAnimationFrame(() => {
      const el = requested.session ? root.current?.querySelector('.session-item[aria-pressed=true]') :
        Array.from(root.current?.querySelectorAll<HTMLElement>('[data-project]') ?? []).find(g => g.dataset.project === project)?.firstElementChild
      el?.scrollIntoView({ block: 'nearest' })
    })
    return () => cancelAnimationFrame(frame)
  }, [current?.id, current?.projectId, mode, model, reveal])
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
        project={mode === 'list' && row.projectId ? model.projects.get(row.projectId)?.project.name : undefined}/>)
      if (open && children) for (let i = children.length - 1; i >= 0; i--) pending.push({ row: children[i], depth: depth + 1 })
    }
    return result
  }
  const { chats, groups, listed } = model
  if (archived && !rows.length) return <p className="no-rows">暂无归档会话</p>
  return <div ref={root} className="session-outline">
    <div className="section-label"><h3>{archived ? '已归档的聊天' : '聊天'}</h3>
      {createChat && <IconButton label="新建聊天" onClick={createChat}><Plus size={14}/></IconButton>}</div>
    {chats.length ? renderRows(allChats ? chats : chats.slice(0,previewCount)) : <p className="no-rows">暂无聊天</p>}
    {chats.length > previewCount && <button className="reveal" onClick={() => showChats(!allChats)}>{allChats ? '收起' : '展示更多'}</button>}
    <div className="section-label"><h3>{archived ? '已归档的项目会话' : '项目'}</h3></div>
    {mode === 'list' ? (listed.length ? renderRows(listed) : <p className="no-rows">暂无项目会话</p>) :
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
}
