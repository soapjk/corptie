import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { Archive, ArrowUpDown, List, PanelsTopLeft, RefreshCw, Search, SquarePen, X } from 'lucide-react'
import type { Draft, Hit, Host, Listing, Project, Session, Sandbox, SessionChange } from '../../../bridge/api'
import { cn, explain, Field, IconButton, Status } from '../../ui/common'
import { Conversation } from '../conversation/Conversation'
import { Create, Find } from './Dialogs'
import { fit, sidebar, sidebarLimit } from './layout'
import { Split } from './Split'
import { ChangeDialog, SessionMenu, type MenuPoint, type MenuAction } from './SessionMenu'
import { SessionOutline, type Reveal } from './SessionOutline'
import type { Mode, Order } from './outline'

const api = window.desktop
const chat: Project = { id: '', name: '聊天' }
const archivedSessions = (cursor: string | null) => api.sessions(cursor, true)
function combine<T extends { id: string }>(prior: T[], next: T[]) {
  const rows = new Map(prior.map(row => [row.id, row]))
  for (const row of next) rows.set(row.id, row)
  return [...rows.values()]
}
function useInventory<T extends { id: string }>(read: (cursor: string | null) => Promise<Listing<T>>, enabled = true) {
  const [items, set] = useState<T[]>([])
  const [error, failed] = useState('')
  const [busy, loading] = useState(true)
  const [cursor, more] = useState<string | null>(null)
  const seq = useRef(0)
  const fetch = useCallback(async (after: string | null = null) => {
    const version = ++seq.current
    loading(true); failed('')
    try {
      const page = await read(after)
      if (version !== seq.current) return
      set(prev => combine(after ? prev : [], page.items))
      more(page.nextCursor)
    } catch (e) { if (version === seq.current) failed(explain(e)) }
    finally { if (version === seq.current) loading(false) }
  }, [read])
  useEffect(() => { if (enabled) void fetch(); return () => { ++seq.current } }, [fetch, enabled])
  const include = (row: T) => set(prev => prev.some(item => item.id === row.id) ? prev : [row, ...prev])
  function update(id: string, value: SessionChange) {
    ++seq.current
    loading(false)
    set(prev => value.action === 'archive' ? prev.filter(row => row.id !== id) :
      prev.map(row => row.id === id ? { ...row, title: value.title } : row))
  }
  return { items, error, busy, include, update, refresh: fetch, more: !busy && cursor ? () => void fetch(cursor) : null }
}
export type Navigation = { id?: string; query?: boolean; token: number }
export function Workbench({ host, navigation }: { host: Host; navigation?: Navigation }) {
  const [archive, setArchive] = useState(false)
  const projects = useInventory(api.projects)
  const sessions = useInventory(api.sessions)
  const history = useInventory(archivedSessions, archive)
  const visible = archive ? history : sessions
  const [selection, select] = useState<Session>()
  const [reveal, setReveal] = useState<Reveal>()
  const [order, sort] = useState<Order>('standard')
  const [mode, setMode] = useState<Mode>('groups')
  const [search, setSearch] = useState(false)
  const [query, setQuery] = useState('')
  const [point, menu] = useState<MenuPoint>()
  const hideMenu = useCallback(() => menu(undefined), [])
  const [change, prompt] = useState<{ session: Session; action: 'archive' | 'restore' | 'rename' }>()
  const [pins, pin] = useState(new Set<string>())
  const [openFloating, detach] = useState<string>()
  const [reload, reloadThread] = useState(0)
  const [creation, setCreation] = useState<Project>()
  const [anchor, setAnchor] = useState<{ session: string; id: string; nonce: number }>()
  const [width, resize] = useState(window.innerWidth)
  const [preferred, setPreferred] = useState<number>(sidebar.initial)
  const size = fit(preferred, width)
  const [target, setTarget] = useState<string>()
  const previous = useRef(0)
  const current = selection ? sessions.items.find(s => s.id === selection.id) ?? selection : sessions.items[0]
  const project = current?.projectId ? projects.items.find(p => p.id === current.projectId) : undefined
  const currentProject = project ?? (current?.projectId ? { id: current.projectId, name: '项目' } : chat)
  const [notice, notify] = useState<{ phase: 'busy' | 'success' | 'error'; text: string }>()
  const floatingDone = useCallback((error?: string) => {
    detach(undefined)
    if (error) notify({ phase: 'error', text: error })
  }, [])
  const attempt = useRef<{ body: string; draft: Draft } | null>(null)
  const navVersion = useRef(0)
  useEffect(() => {
    if (notice?.phase !== 'success') return
    const timer = setTimeout(() => notify(undefined), 4500)
    return () => clearTimeout(timer)
  }, [notice])
  const refresh = useCallback(() => {
    void projects.refresh()
    void sessions.refresh()
    if (archive) void history.refresh()
  }, [projects.refresh, sessions.refresh, history.refresh, archive])
  useEffect(() => {
    const update = () => resize(window.innerWidth)
    window.addEventListener('resize', update)
    const off = api.onEvent(e => { if (e.kind === 'refresh') refresh() })
    return () => { window.removeEventListener('resize', update); off() }
  }, [refresh])

  const choose = useCallback((row: Session) => {
    navVersion.current++
    setTarget(undefined)
    select(row)
    detach(undefined)
    setAnchor(undefined)
    setSearch(false)
    setQuery('')
    setReveal({ project: row.projectId ?? undefined, session: row.id })
  }, [])
  function searching(on: boolean) {
    navVersion.current++
    setSearch(on)
    setQuery('')
    setTarget(undefined)
    if (on) setArchive(false)
  }
  useEffect(() => {
    if (!navigation || previous.current === navigation.token) return
    previous.current = navigation.token
    setArchive(false)
    if (navigation.query) {
      setPreferred(prev => prev || sidebar.initial)
      searching(true)
    } else if (navigation.id) {
      searching(false)
      setTarget(navigation.id)
    }
  }, [navigation])
  useEffect(() => {
    if (!target) return
    const row = sessions.items.find(s => s.id === target || s.logicalSessionId === target)
    if (row) choose(row)
    else if (sessions.more && !sessions.error) sessions.more()
  }, [target, sessions.items, sessions.more, sessions.error, choose])

  function pick(row: Hit) {
    if (row.kind === 'project') {
      const id = row.projectId || row.resourceId
      if (!projects.items.some(p => p.id === id)) projects.include({ id, name: row.title })
      searching(false)
      setMode('groups')
      setReveal({ project: id })
      return
    }
    if (!row.sessionId) return
    const found = sessions.items.find(s => s.id === row.sessionId)
    const item = found ?? { id: row.sessionId, projectId: row.projectId, title: row.title }
    if (!found) sessions.include(item)
    choose(item)
    if (row.kind === 'message') setAnchor({ session: row.sessionId, id: row.resourceId, nonce: Date.now() })
  }
  const creating = notice?.phase === 'busy'
  const canCreateChat = !archive && host.chat && !creating
  const canCreateTask = !archive && host.tasks && !creating
  const initialProject = canCreateTask && project ? project : canCreateChat ? chat : canCreateTask ? projects.items[0] : undefined
  async function create(input: Omit<Draft,'requestId'>, permission?: Sandbox) {
    if (creating) return
    const version = navVersion.current
    const body = JSON.stringify(input)
    if (attempt.current?.body !== body) {
      attempt.current = { body, draft: { ...input, requestId: crypto.randomUUID() } }
    }
    setCreation(undefined)
    notify({ phase: 'busy', text: '正在创建「' + input.title + '」' })
    try {
      const id = await api.create(attempt.current.draft)
      attempt.current = null
      const item = { id, title: input.title, projectId: input.projectId,
        sessionKind: input.projectId ? 'worker' : 'assistantChat', updatedAt: new Date().toISOString() }
      let warning = ''
      if (permission) {
        try { await api.initialPermissions(id, permission) }
        catch { warning = '，初始权限未确认，请在目标设备核对后再发消息。' }
      }
      sessions.include(item)
      if (!warning && version === navVersion.current) { setArchive(false); choose(item) }
      notify({ phase: warning ? 'error' : 'success', text: '已创建「' + input.title + '」' + warning })
    } catch (e) {
      notify({ phase: 'error', text: '「' + input.title + '」' + explain(e) })
    }
  }
  function menuAction(action: MenuAction) {
    if (!point) return
    hideMenu()
    const { session } = point
    const { id } = session
    if (action === 'rename' || action === 'archive') {
      prompt({ session, action: archive ? 'restore' : action })
    } else if (action === 'pin') {
      pin(prev => {
        const next = new Set(prev)
        if (prev.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
    } else if (action === 'copy') {
      void api.copy(session.title).then(() => notify({ phase: 'success', text: '名称已复制' }),
        () => notify({ phase: 'error', text: '复制失败' }))
    } else {
      choose(session)
      if (action === 'float') detach(id)
      else {
        reloadThread(v => v + 1)
        refresh()
      }
    }
  }
  async function applyChange(input: SessionChange) {
    if (!change || creating) return
    const { session } = change
    const { id } = session
    prompt(undefined)
    notify({ phase: 'busy', text: '正在更新「' + session.title + '」' })
    try {
      await api.changeSession(id, input)
      if (input.action === 'rename') {
        sessions.update(id, input)
        select(old => old?.id === id ? { ...old, title: input.title } : old)
      } else {
        const source = input.archived ? sessions : history
        const destination = input.archived ? history : sessions
        source.update(id, input)
        destination.include(session)
        if (input.archived) select(old => old?.id === id ? undefined : old)
      }
      notify({ phase: 'success', text: input.action === 'rename' ? '已重命名为「' + input.title + '」' :
        (input.archived ? '已归档' : '已恢复') + '「' + session.title + '」' })
    } catch (e) {
      refresh()
      notify({ phase: 'error', text: /CONNECTION_FAILED|UNCERTAIN|INVALID_RESPONSE/.test(String(e)) ?
        '未收到确认，正在刷新列表，请先核对会话状态。' : explain(e) })
    }
  }
  const results = search && !!query.trim()
  return <section className="workbench" style={{ '--sidebar': size + 'px' } as CSSProperties}>
    <aside className="session-sidebar" aria-label="会话导航" hidden={!size}
      onKeyDown={e => { if (e.key === 'Escape' && !e.nativeEvent.isComposing) searching(false) }}>
      <header className="outline-toolbar">
        <IconButton label="搜索会话和聊天记录" aria-pressed={search} onClick={() => searching(!search)}><Search size={16}/></IconButton>
        <label className="outline-option" title="排序方式">
          <ArrowUpDown size={15}/>
          <select aria-label="排序方式" value={order} onChange={e => sort(e.target.value as Order)}>
            <option value="standard">默认顺序</option><option value="updated">最近更新</option><option value="name">名称</option>
          </select>
        </label>
        <label className="outline-option" title="视图">
          {mode === 'list' ? <List size={16}/> : <PanelsTopLeft size={16}/>}
          <select aria-label="视图" value={mode} onChange={e => setMode(e.target.value as Mode)}>
            <option value="groups">分组</option><option value="list">列表</option>
          </select>
        </label>
        <IconButton label={archive ? '返回活动会话' : '查看归档会话'} aria-pressed={archive}
          onClick={() => { searching(false); setArchive(!archive) }}><Archive size={16}/></IconButton>
      </header>
      {search && <Field autoFocus value={query} onChange={setQuery} label="搜索项目、任务和聊天记录"/>}
      {!archive && <button className="create-session" aria-label="新建会话" disabled={!initialProject}
        onClick={() => setCreation(initialProject)}><SquarePen size={15}/>新建</button>}
      {results && <Find key={query.trim()} query={query.trim()} pick={pick}/>}
      <div className="scroller outline-scroll" hidden={results}>
        {(projects.error || (projects.busy && !projects.items.length)) &&
          <Status error={projects.error} retry={() => void projects.refresh()}/>}
        {(visible.error || (visible.busy && !visible.items.length)) &&
          <Status error={visible.error} retry={() => void visible.refresh()}/>}
        <SessionOutline projects={projects.items} rows={visible.items} current={current} mode={mode} order={order}
          archived={archive} pins={pins} menu={menu} choose={choose} reveal={reveal} createChat={canCreateChat ? () => setCreation(chat) : undefined}
          createTask={canCreateTask ? setCreation : undefined}/>
        {projects.more && <button className="more" onClick={projects.more}>加载更多项目</button>}
        {visible.more && <button className="more" onClick={visible.more}>加载更多会话</button>}
        {target && !sessions.busy && !sessions.more && <p role="status">找不到对应会话 <button onClick={() => setTarget(undefined)}><X size={13}/></button></p>}
      </div>
      <footer className="source"><span className={cn('dot', !host.demo && 'connected')}/><span className="clip">{host.name}</span>
        <IconButton label="刷新列表" disabled={projects.busy || visible.busy} onClick={refresh}><RefreshCw size={13}/></IconButton>
      </footer>
    </aside>
    <div className={cn('boundary', !size && 'folded')}>
      <Split name="会话栏宽" width={size} min={sidebar.min} max={sidebarLimit(width)} change={setPreferred}/>
    </div>
    <main className="thread-area">
      {current ? <Conversation key={current.id + '/' + reload} item={current} openFloating={openFloating === current.id} floatingDone={floatingDone} project={currentProject} projects={projects.items} sessions={sessions.items}
          anchor={anchor?.session === current.id ? anchor : undefined} demo={host.demo} scope={host.scope}/> :
        <div className="empty"><h2>会话</h2>
          {sessions.busy ? <Status/> : sessions.more ? <button onClick={sessions.more}>加载更多会话</button> :
          initialProject ? <button className="primary" onClick={() => setCreation(initialProject)}><SquarePen size={15}/>新建会话</button> :
          <span>设备没有开放创建权限</span>}</div>}
    </main>
    {point && <SessionMenu point={point} close={hideMenu} busy={creating} archived={archive}
      pinned={pins.has(point.session.id)} manage={host.tasks} run={menuAction}/>}
    {change && <ChangeDialog {...change} close={() => prompt(undefined)} submit={applyChange}/>}
    {creation && <Create project={creation.id ? creation : undefined} close={() => setCreation(undefined)} submit={create}
      retry={attempt.current?.draft.projectId === (creation.id || null) ? attempt.current.draft : undefined}/>}
    {notice && createPortal(<div className={cn('notification', notice.phase)} role={notice.phase === 'error' ? 'alert' : 'status'}>
      <span>{notice.text}</span>
      {!creating && <IconButton label="关闭通知" onClick={() => notify(undefined)}><X size={14}/></IconButton>}
    </div>, document.body)}
  </section>
}
