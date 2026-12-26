import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Search, SquarePen, X, FolderPlus } from 'lucide-react'
import type { Draft, Hit, Host, Project, Session, SessionChange } from '../../../bridge/api'
import { cn, explain, Field, IconButton, Modal, Status } from '../../ui/common'
import { Conversation } from '../conversation/Conversation'
import { seedDraft } from '../conversation/Composer'
import type { Creation } from '../../../client/creation'
import { Create, Find, NewProject } from './Dialogs'
import { Boundary, useSidebar } from '../../app/Sidebar'
import { DeviceNotice, DeviceSelector, useDevices } from './Devices'
import { rawID, scoped, scopeOf } from '../../../bridge/devices'
import { useInventory, readChatBots, readProjects, readArchive, readSessions } from './useInventory'
import { sessionRow, titleDevice } from './inventory'
import { OutlineOptions } from './OutlineOptions'
import { AccountIdentity } from '../settings/Account'
import { ChangeDialog, SessionMenu, type MenuPoint, type MenuAction } from './SessionMenu'
import { SessionOutline, type Reveal } from './SessionOutline'
import type { ChatBot, Mode, Order } from './outline'

const api = window.desktop
const chat: Project = { id: '', name: '聊天' }
export type Navigation = { id?: string; query?: boolean; archive?: boolean; token: number }
export function Workbench({ host, navigation, account }: { host: Host; navigation?: Navigation; account: () => void }) {
  const { active, revision, directory, busy: discovering } = useDevices()
  const { folded, restore } = useSidebar()
  const [archive, setArchive] = useState(false)
  const projects = useInventory<Project>(active, revision, readProjects)
  const sessions = useInventory<Session>(active, revision, readSessions)
  const history = useInventory<Session>(active, revision, readArchive, archive)
  const chatDevices = useMemo(() => active.filter(d => d.chat), [active])
  const bots = useInventory<ChatBot>(chatDevices, revision, readChatBots, true, 'roles')
  const visible = archive ? history : sessions
  const [selection, select] = useState<Session>()
  const [reveal, setReveal] = useState<Reveal>()
  const [order, sort] = useState<Order>(() => {
    const v = localStorage.getItem('console.workOutline.sort')
    return v === 'standard' || v === 'name' ? v : 'updated'
  })
  const [mode, setMode] = useState<Mode>(() => {
    const v = localStorage.getItem('console.navigationMode')
    return v === 'list' || v === 'cards' ? v : 'groups'
  })
  useEffect(() => { localStorage.setItem('console.navigationMode', mode) }, [mode])
  useEffect(() => { localStorage.setItem('console.workOutline.sort', order) }, [order])
  const [search, setSearch] = useState(false)
  const [query, setQuery] = useState('')
  const [point, menu] = useState<MenuPoint>()
  const hideMenu = useCallback(() => menu(undefined), [])
  const [change, prompt] = useState<{ session: Session; action: 'archive' | 'restore' | 'rename' }>()
  const [pins, pin] = useState(new Set<string>())
  const [openFloating, detach] = useState<string>()
  const [reload, reloadThread] = useState(0)
  const [creation, setCreation] = useState<Creation>()
  const [newProject, showProject] = useState(false)
  const [chatPicker, pickDevice] = useState(false)
  const [anchor, setAnchor] = useState<{ session: string; id: string; nonce: number }>()
  const attemptedPage = useRef<string>('')
  const [target, setTarget] = useState<{ session: string }>()
  const previous = useRef(0)
  const routeKey = active.map(d => d.scope).join(',')
  const routes = useMemo(() => new Map(active.map(d => [d.scope, d])), [active])
  const owner = (id: string) => routes.get(scopeOf(id))
  const selected = selection && owner(selection.id) ? selection : undefined
  const current = selected ? sessions.items.find(s => s.id === selected.id) ?? selected :
    sessions.items.find(row => !row.summaryOnly)
  const device = current && owner(current.id)
  const project = current?.projectId ? projects.items.find(p => p.id === current.projectId) : undefined
  const currentProject = project ?? (current?.projectId ? { id: current.projectId, name: '项目' } : chat)
  const onDevice = useMemo(() => ({
    projects: projects.items.filter(p => scopeOf(p.id) === device?.scope),
    sessions: sessions.items.filter(s => scopeOf(s.id) === device?.scope)
  }), [device?.scope, projects.items, sessions.items])
  const [archiveItem, inspect] = useState<Session>()
  const summary = archiveItem && history.items.find(item => item.id === archiveItem.id)
  const creatingOn = creation && routes.get(creation.scope)
  const [notice, notify] = useState<{ phase: 'busy' | 'success' | 'error'; text: string }>()
  const floatingDone = useCallback((error?: string) => {
    detach(undefined)
    if (error) notify({ phase: 'error', text: error })
  }, [])
  const attempt = useRef<{ body: string; scope: string; draft: Draft; message: string } | null>(null)
  useEffect(() => () => { attempt.current = null }, [])
  const navVersion = useRef(0)
  useEffect(() => {
    if (notice?.phase !== 'success') return
    const timer = setTimeout(() => notify(undefined), 4500)
    return () => clearTimeout(timer)
  }, [notice])
  const refresh = useCallback(() => {
    void projects.refresh()
    void sessions.refresh()
    void bots.refresh()
    if (archive) void history.refresh()
  }, [projects.refresh, sessions.refresh, bots.refresh, history.refresh, archive])
  useEffect(() => {
    navVersion.current++
    hideMenu()
    prompt(undefined)
    pickDevice(false)
    setTarget(undefined)
    setAnchor(undefined)
    inspect(undefined)
    detach(undefined)
    notify(prev => prev?.phase === 'busy' ? prev : undefined)
  }, [routeKey, hideMenu])
  useEffect(() => {
    if (current && selected !== current) select(current)
  }, [current, selected])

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
    setArchive(!!navigation.archive)
    if (navigation.archive || navigation.query) restore()
    if (navigation.archive) {
      searching(false)
    } else if (navigation.query) {
      searching(true)
    } else if (navigation.id) {
      searching(false)
      setTarget({ session: scoped(host.scope, navigation.id) })
    }
  }, [navigation, host.scope, restore])
  useEffect(() => {
    if (!target) { attemptedPage.current = ''; return }
    const row = sessions.items.find(s => s.id === target.session || s.logicalSessionId === target.session)
    if (row) {
      choose(row)
    } else if (attemptedPage.current !== target.session && sessions.hasMore(scopeOf(target.session)) && !sessions.error) {
      attemptedPage.current = target.session
      sessions.next(scopeOf(target.session))
    }
  }, [target, sessions.items, sessions.more, sessions.error, choose])

  function pick(row: Hit) {
    const device = owner(row.id)
    if (!device) return
    if (row.kind === 'project') {
      const id = row.projectId || row.resourceId
      if (!projects.items.some(p => p.id === id)) projects.include({ id, name: row.title, device: titleDevice(device), canCreate: false })
      searching(false)
      setMode('groups')
      setReveal({ project: id })
      return
    }
    if (!row.sessionId) return
    const found = sessions.items.find(s => s.id === row.sessionId || s.logicalSessionId === row.sessionId)
    const item = found ?? { id: row.sessionId, projectId: row.projectId, title: row.title,
      device: titleDevice(device), summaryOnly: !!device.readOnly || device.messages === false }
    if (!found) sessions.include(item)
    choose(item)
    if (row.kind === 'message') setAnchor({ session: item.id, id: row.resourceId, nonce: Date.now() })
  }
  const creating = notice?.phase === 'busy'
  const canCreateChat = !archive && !!chatDevices.length && !creating
  const canCreateTask = !archive && active.some(d => d.tasks) && !creating
  const beginChat = useCallback((bot?: ChatBot) => {
    if (bot) setCreation({ scope: scopeOf(bot.id), roleId: rawID(bot.id) })
    else if (chatDevices.length === 1) setCreation({ scope: chatDevices[0].scope })
    else pickDevice(true)
  }, [chatDevices])
  const beginTask = useCallback((p: Project) => setCreation({ project: p, scope: scopeOf(p.id) }), [])
  const start = archive || creating ? undefined :
    current?.projectId ? (project?.canCreate && device?.tasks ? () => beginTask(project) : undefined) :
    device ? (device.chat ? () => setCreation({ scope: device.scope, roleId: current?.roleId && scopeOf(current.roleId) === device.scope ? rawID(current.roleId) : undefined }) : undefined) :
    canCreateChat ? () => beginChat() : undefined

  async function create(input: Omit<Draft,'requestId'>, message: string) {
    if (creating || !creatingOn || !creation || creation.awaitingProject ||
        (creation.project ? !creatingOn.tasks || scopeOf(creation.project.id) !== creation.scope ||
          rawID(creation.project.id) !== input.projectId : !creatingOn.chat || input.projectId !== null)) return
    const { scope } = creatingOn
    const version = navVersion.current
    const body = JSON.stringify(input)
    const draft = attempt.current?.body === body && attempt.current.scope === scope ?
      attempt.current.draft : { ...input, requestId: crypto.randomUUID() }
    const pending = { body, scope, draft, message }
    attempt.current = pending
    setCreation(undefined)
    notify({ phase: 'busy', text: '正在创建「' + input.title + '」' })
    try {
      const raw = await api.create(draft, scope)
      if (attempt.current !== pending) return
      const id = scoped(scope, raw)
      seedDraft(id, message)
      attempt.current = null
      const createdAt = new Date().toISOString()
      const item = sessionRow(creatingOn, { id: raw, title: input.title, projectId: input.projectId, roleId: input.agentId,
        sessionKind: input.projectId ? 'worker' : 'assistantChat', updatedAt: createdAt, sortAt: createdAt })
      sessions.include(item)
      sessions.reload(creatingOn)
      if (version === navVersion.current) { setArchive(false); choose(item) }
      notify({ phase: 'success', text: '已创建「' + input.title + '」' })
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
    } else if (action === 'closeFloat') {
      void api.floatingState(id, 'close').catch(e => notify({ phase: 'error', text: explain(e) }))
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
        else inspect(undefined)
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
  const menuDevice = point && owner(point.session.id)
  return <section className="workbench">
    <aside className="session-sidebar" aria-label="会话导航" hidden={folded}
      onKeyDown={e => { if (e.key === 'Escape' && !e.nativeEvent.isComposing) searching(false) }}>
      <header className="outline-toolbar">
        <button className="account-link" aria-label="我的账号" title="我的账号" onClick={account}><AccountIdentity/></button>
        <DeviceSelector/>
        <span className="spacer"/>
        <IconButton label={search ? '关闭搜索' : '搜索项目和会话记录'} aria-pressed={search} onClick={() => searching(!search)}>
          {search ? <X size={15}/> : <Search size={16}/>}
        </IconButton>
        <OutlineOptions mode={mode} order={order} archive={archive} view={setMode} sort={sort} refresh={refresh}
          toggleArchive={() => { searching(false); inspect(undefined); setArchive(!archive) }}/>
        {host.local && <IconButton label="新建本机项目" onClick={() => showProject(true)}><FolderPlus size={15}/></IconButton>}
        <IconButton className="create-session" label="新建会话" disabled={!start} onClick={start}><SquarePen size={15}/></IconButton>
      </header>
      {search && <Field autoFocus value={query} onChange={setQuery} label="搜索项目和会话记录"/>}
      <DeviceNotice/>
      {archive && <button className="archive-return" onClick={() => setArchive(false)}>返回活动会话</button>}
      {results && <Find key={query.trim()} query={query.trim()} pick={pick}/>}
      <div className="scroller outline-scroll" hidden={results}>
        {(projects.error || (projects.busy && !projects.items.length)) &&
          <Status error={projects.error}/>}
        {(visible.error || (visible.busy && !visible.items.length)) &&
          <Status error={visible.error}/>}
        {bots.error && <Status error={bots.error}/>}
        {!!active.length && <SessionOutline bots={bots.items} projects={projects.items} rows={visible.items} current={archive ? summary : current}
          mode={mode} order={order}
          archived={archive} pins={pins} menu={menu} choose={archive ? inspect : choose} reveal={archive ? undefined : reveal}
          createChat={canCreateChat ? beginChat : undefined} createTask={canCreateTask ? beginTask : undefined}/>}
        {projects.more && <button className="more" onClick={() => projects.next()}>加载更多项目</button>}
        {visible.more && <button className="more" onClick={() => visible.next()}>加载更多会话</button>}
        {target && !sessions.busy && !sessions.hasMore(scopeOf(target.session)) && <p role="status">找不到对应会话
          <IconButton label="关闭提示" onClick={() => setTarget(undefined)}><X size={13}/></IconButton></p>}
      </div>
    </aside>
    {folded && <div className="compact-tools">
      <DeviceSelector/>
      <IconButton label="搜索项目和会话记录" onClick={() => { restore(); searching(true) }}><Search size={16}/></IconButton>
      <IconButton className="create-session" label="新建会话" disabled={!start} onClick={start}><SquarePen size={15}/></IconButton>
    </div>}
    <Boundary name="会话栏宽"/>
    <main className="thread-area">
      {archive ? <div className="empty archive-preview">
        <h2>{summary?.title || '归档会话'}</h2><p>{summary?.device?.name}</p>
        <p>{summary?.summary || summary?.updatedAt}</p>
        {summary ? summary.summaryOnly ? <p>归档 · 只读，请在对应设备恢复或删除。</p> :
          summary.projectId && summary.sessionKind !== 'projectChat' &&
          <button disabled={creating} onClick={() => prompt({ session: summary, action: 'restore' })}>恢复会话</button>
          : <p>选择归档会话查看摘要</p>}
      </div> : current?.summaryOnly ? <div className="empty archive-preview">
        <h2>{current.title}</h2><span>{current.device?.name} · 只读</span><p>{current.summary || current.updatedAt}</p>
      </div> : current && device && device.messages !== false && !device.readOnly ? <Conversation key={current.id + '/' + reload}
          item={current} updateRow={sessions.patch} openFloating={openFloating === current.id} floatingDone={floatingDone}
          project={currentProject} {...onDevice} anchor={anchor?.session === current.id ? anchor : undefined}
          demo={device.demo} scope={device.scope}/> :
        <div className="empty"><h2>会话</h2>
          {host.local && !projects.busy && !projects.items.length && <>
            <p className="caption">在「设置 → 执行引擎」登录 Codex，然后新建项目和任务会话。</p>
            <button onClick={() => showProject(true)}><FolderPlus size={15}/>新建本机项目</button>
          </>}
          {sessions.busy || (!directory && discovering) ? <Status/> :
          sessions.more ? <button onClick={() => sessions.next()}>加载更多会话</button> :
          start ? <button className="primary" onClick={start}><SquarePen size={15}/>新建会话</button> :
          <span>{!active.length ? '未连接所选设备' : '设备没有开放创建权限'}</span>}</div>}
    </main>
    {point && menuDevice && !menuDevice.readOnly && <SessionMenu point={point} close={hideMenu} busy={creating} archived={archive}
      pinned={pins.has(point.session.id)} manage={menuDevice.tasks} run={menuAction}/>}
    {change && owner(change.session.id) && !owner(change.session.id)?.readOnly && <ChangeDialog {...change} close={() => prompt(undefined)} submit={applyChange}/>}
    {newProject && host.local && <NewProject close={() => showProject(false)} created={p => {
      showProject(false)
      const item = { ...p, id: scoped(host.scope, p.id), canCreate: host.tasks }
      if (owner(item.id)) projects.include(item)
      setArchive(false)
      searching(false)
    }}/>}
    {chatPicker && <Modal label="选择聊天设备" close={() => pickDevice(false)}>
      {chatDevices.map(d => <button key={d.scope} onClick={() => { pickDevice(false); setCreation({ scope: d.scope }) }}>{d.name}</button>)}
    </Modal>}
    {creation && <Create target={creation} changeTarget={setCreation} devices={active} projects={projects.items}
      bots={bots.items} close={() => setCreation(undefined)} submit={create}
      retry={attempt.current?.scope === creation.scope && (!creation.roleId || creation.roleId === attempt.current.draft.agentId) && attempt.current.draft.projectId ===
        (creation.project ? rawID(creation.project.id) : null) ? attempt.current : undefined}/>}
    {notice && createPortal(<div className={cn('notification', notice.phase)} role={notice.phase === 'error' ? 'alert' : 'status'}>
      <span>{notice.text}</span>
      {!creating && <IconButton label="关闭通知" onClick={() => notify(undefined)}><X size={14}/></IconButton>}
    </div>, document.body)}
  </section>
}
