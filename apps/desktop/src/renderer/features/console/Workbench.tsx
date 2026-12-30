import { ProjectSettings } from './ProjectSettings'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronRight, Plus, Search, X, FolderPlus } from 'lucide-react'
import type { Draft, Hit, Host, Project, Session, SessionChange } from '../../../bridge/api'
import { cn, explain, IconButton, Modal, Status } from '../../ui/common'
import { Conversation } from '../conversation/Conversation'
import { seedDraft } from '../conversation/Composer'
import type { Creation } from '../../../client/creation'
import { Create, Find, NewProject, type PendingProject } from './Dialogs'
import { NotificationButton, useOperationResult } from '../../app/Notifications'
import { SidebarSource, useSidebar } from '../../app/Sidebar'
import { DeviceNotice, useDevices } from './Devices'
import { rawID, scoped, scopeOf } from '../../../bridge/devices'
import { useInventory, readChatBots, readProjects, readArchive, readSessions } from './useInventory'
import { projectRow, sessionRow, titleDevice } from './inventory'
import { OutlineOptions } from './OutlineOptions'
import { CodexAccounts } from '../settings/LocalHost'
import { AccountIdentity } from '../settings/Account'
import { ChangeDialog, SessionMenu, type MenuPoint, type MenuAction } from './SessionMenu'
import { SessionOutline, type Reveal } from './SessionOutline'
import type { ChatBot, Mode, Order } from './outline'

const CollaborationCenter = lazy(()=>import('./CollaborationCenter'))
const api = window.desktop
const chat: Project = { id: '', name: '聊天' }
export type Navigation = { collaboration?:boolean; id?: string; query?: boolean; archive?: boolean; token: number }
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
  const [localPins, pin] = useState(new Set<string>())
  const pins = useMemo(() => new Set([...localPins, ...sessions.items.filter(row => row.pinned).map(row => row.id)]),
    [localPins, sessions.items])
  const [openFloating, detach] = useState<string>()
  const [reload, reloadThread] = useState(0)
  const [creation, setCreation] = useState<Creation>()
  const [center,showCenter] = useState(false)
  const localCollaboration = active.find(d=>d.local && d.online && d.localCollaboration && !d.readOnly)
  useEffect(()=>{if (!localCollaboration) showCenter(false)},[localCollaboration?.scope])
  const [management,manage] = useState<{initial?:string;archive?:Session}>()
  const [newProject, showProject] = useState(false)
  const [pendingProject, rememberProject] = useState<PendingProject>()
  const projectHosts = active.filter(d => d.kind === 'direct' && d.online && !d.demo && !d.readOnly && (d.local || d.projectCreation))
  const openProject = useCallback(() => showProject(true), [])
  const [chatPicker, pickDevice] = useState(false)
  const [anchor, setAnchor] = useState<{ session: string; id: string; nonce: number }>()
  const [target, setTarget] = useState<{ session: string }>()
  const previous = useRef(0)
  const routeKey = active.map(d => d.scope).join(',')
  const routes = useMemo(() => new Map(active.map(d => [d.scope, d])), [active])
  const owner = (id: string) => routes.get(scopeOf(id))
  const manageable = useMemo(()=>projects.items.filter(p=>{
    const d = routes.get(scopeOf(p.id))
    return d?.kind === 'direct' && d.online && d.projectManagement && !d.readOnly
  }),[projects.items,routes])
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
  useOperationResult(notice?.text, notice?.phase)
  const floatingDone = useCallback((error?: string) => {
    detach(undefined)
    if (error) notify({ phase: 'error', text: error })
  }, [])
  const attempt = useRef<{ body: string; scope: string; draft: Draft; message: string; files:File[] } | null>(null)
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
    if (!on) setQuery('')
    setTarget(undefined)
    if (on) setArchive(false)
  }
  useEffect(() => {
    if (!navigation || previous.current === navigation.token) return
    if (navigation.collaboration && (discovering || sessions.busy)) return
    previous.current = navigation.token
    if (navigation.collaboration) {
      if (localCollaboration) showCenter(true)
      else notify({phase:'error',text:'请先选中允许协作的本机设备。'})
      return
    }
    setArchive(!!navigation.archive)
    if (navigation.archive || navigation.query) restore()
    if (navigation.archive) {
      searching(false)
    } else if (navigation.query) {
      searching(true)
    } else if (navigation.id) {
      searching(false)
      setTarget({ session: navigation.id })
    }
  }, [navigation, host.scope, restore, discovering, sessions.busy])
  useEffect(() => {
    if (!target) return
    const row = sessions.items.find(s => s.id === target.session || s.logicalSessionId === target.session)
    if (row) choose(row)
  }, [target, sessions.items, choose])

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

  const firstMessage = useRef<{ id: string; text: string; files:WeakRef<File[]>; navigation: number; expires: number } | null>(null)
  useEffect(() => api.onEvent(e => {
    if (e.kind !== 'authorizationRemoved') return
    if (attempt.current?.scope === e.scope) attempt.current = null
    if (firstMessage.current && scopeOf(firstMessage.current.id) === e.scope) firstMessage.current = null
    setCreation(prev => prev?.scope === e.scope ? undefined : prev)
    manage(prev=>prev?.initial && scopeOf(prev.initial)===e.scope ? undefined : prev)
  }),[])
  const claimFirst = useCallback((id: string, text: string, files:File[]) => {
    const intent = firstMessage.current
    if (!intent || intent.id !== id) return false
    firstMessage.current = null
    return Date.now() < intent.expires && intent.navigation === navVersion.current && intent.text === text && intent.files.deref() === files
  }, [])
  async function create(input: Omit<Draft,'requestId'>, message: string, sendFirst: boolean, files:File[]) {
    if (creating || !creatingOn || !creation || creation.awaitingProject ||
        (creation.parent ? rawID(creation.parent.id) : undefined) !== input.parentLogicalSessionId ||
        (creation.project ? !creatingOn.tasks || scopeOf(creation.project.id) !== creation.scope ||
          rawID(creation.project.id) !== input.projectId : !creatingOn.chat || input.projectId !== null)) return
    const { scope } = creatingOn
    const version = navVersion.current
    const body = JSON.stringify(input)
    const draft = attempt.current?.body === body && attempt.current.scope === scope ?
      attempt.current.draft : { ...input, requestId: crypto.randomUUID() }
    const pending = { body, scope, draft, message, files }
    attempt.current = pending
    setCreation(undefined)
    notify({ phase: 'busy', text: '正在创建「' + input.title + '」' })
    try {
      const raw = await api.create(draft, scope)
      if (attempt.current !== pending) return
      const id = scoped(scope, raw)
      const seeded = seedDraft(id, message, files)
      attempt.current = null
      const createdAt = new Date().toISOString()
      const item = sessionRow(creatingOn, { id: raw, parentLogicalSessionId:input.parentLogicalSessionId, title: input.title, projectId: input.projectId, roleId: input.agentId,
        sessionKind: input.discussion ? 'projectChat' : input.projectId ? 'worker' : 'assistantChat', updatedAt: createdAt, sortAt: createdAt })
      sessions.include(item)
      sessions.reload(creatingOn)
      if (version === navVersion.current) {
        setArchive(false)
        choose(item)
        if (seeded && sendFirst) firstMessage.current = { id, text: message, files:new WeakRef(files), navigation: navVersion.current, expires: Date.now() + 30000 }
      }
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
    if (action === 'child') {
      const project = projects.items.find(p=>p.id===session.projectId && p.canCreate)
      if (!project || !session.logicalSessionId || session.parentLogicalSessionId || scopeOf(project.id)!==scopeOf(id))
        return notify({phase:'error',text:'项目或父任务不可用，请刷新列表。'})
      setCreation({scope:scopeOf(id),project,parent:{id:session.logicalSessionId,title:session.title}})
    } else if (action === 'rename' || action === 'archive') {
      prompt({ session, action: archive ? 'restore' : action })
    } else if (action === 'pin') {
      if (menuDevice && !menuDevice.demo && session.logicalSessionId && session.sessionPurpose !== 'coordinationShadow') {
        const pinned = !session.pinned
        notify({ phase: 'busy', text: '正在更新置顶状态' })
        void api.sessionAction(id, { op: 'pin', pinned, requestId: crypto.randomUUID() }).then(() => {
          sessions.patch(id, row => ({ ...row, pinned }))
          notify({ phase: 'success', text: pinned ? '已置顶' : '已取消置顶' })
        }, e => { refresh(); notify({ phase: 'error', text: explain(e) }) })
        return
      }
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
    <SidebarSource
      search={search ? { label: '搜索项目和会话记录', value: query, onChange: setQuery } : undefined}
      openSearch={() => { restore(); searching(true) }}
      focusRequest={navigation?.token} cancel={search ? () => searching(false) : undefined}
      tools={<>
        <IconButton label={search ? '关闭搜索' : '搜索项目和会话记录'} aria-pressed={search} onClick={() => searching(!search)}>
          <Search size={15}/>
        </IconButton>
        <OutlineOptions mode={mode} order={order} archive={archive} view={setMode} sort={sort} refresh={refresh}
          collaboration={localCollaboration ? ()=>showCenter(true) : undefined}
          manage={!archive && manageable.length ? ()=>manage({initial:manageable.find(p=>p.id===current?.projectId)?.id}) : undefined}
          toggleArchive={() => { searching(false); inspect(undefined); setArchive(!archive) }}/>
      </>}
      account={<button className="account-link" aria-label="我的账号" onClick={account}>
        <AccountIdentity detail/><ChevronRight size={12} aria-hidden="true"/>
      </button>}
      primary={<>
        <NotificationButton/>
        <IconButton className="create-session" label="新建会话" disabled={!start} onClick={start}><Plus size={19}/></IconButton>
      </>}/>
    <aside className="session-sidebar" id="sidebar-console" aria-label="会话导航" hidden={folded}
      onKeyDown={e => { if (e.key === 'Escape' && !e.nativeEvent.isComposing) searching(false) }}>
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
          createProject={projectHosts.length && !archive ? openProject : undefined}
          createChat={canCreateChat ? beginChat : undefined} createTask={canCreateTask ? beginTask : undefined}/>}
        {target && !sessions.busy && !sessions.error && <p role="status">找不到对应会话
          <IconButton label="关闭提示" onClick={() => setTarget(undefined)}><X size={13}/></IconButton></p>}
      </div>
    </aside>
    <main className="thread-area">
      {archive ? <div className="empty archive-preview">
        <h2>{summary?.title || '归档会话'}</h2><p>{summary?.device?.name}</p>
        <p>{summary?.summary || summary?.updatedAt}</p>
        {summary ? summary.summaryOnly ? <p>归档 · 只读，请在对应设备恢复或删除。</p> :
          summary.projectId && summary.sessionKind !== 'projectChat' && summary.sessionPurpose !== 'coordinationShadow' &&
          <button disabled={creating} onClick={() => prompt({ session: summary, action: 'restore' })}>恢复会话</button>
          : <p>选择归档会话查看摘要</p>}
        {summary && !summary.summaryOnly && summary.logicalSessionId && summary.logicalSessionId===summary.workerSessionId &&
          summary.sessionPurpose!=='coordinationShadow' && !summary.shadowOwnerSessionId && owner(summary.id)?.sessionCleanup &&
          manageable.some(p=>p.id===summary.projectId) &&
          <button disabled={creating} onClick={()=>manage({initial:summary.projectId!,archive:summary})}>删除预检</button>}
      </div> : current?.summaryOnly ? <div className="empty archive-preview">
        <h2>{current.title}</h2><span>{current.device?.name} · 只读</span><p>{current.deletionStatus === 'delete_failed' ? '上次删除未完成，请在主机的会话列表中重新检查。' : current.summary || current.updatedAt}</p>
      </div> : current && device && device.messages !== false && !device.readOnly ? <Conversation key={current.id + '/' + reload}
          chooseContext={device.kind === 'direct' && device.inspectorWrite ? choose : undefined}
          item={current} menu={menu} claimFirst={claimFirst} updateRow={sessions.patch} openFloating={openFloating === current.id} floatingDone={floatingDone}
          project={currentProject} {...onDevice} anchor={anchor?.session === current.id ? anchor : undefined}
          demo={device.demo} nativeNotifications={!!host.local} localWorkspaceRecovery={!!device.local && !!device.localWorkspaceRecovery}
          localCollaboration={!!device.local && !!device.localCollaboration} scope={device.scope}/> :
        <div className="empty"><h2>会话</h2>
          {host.local && routes.has(host.scope) && !projects.busy && !projects.items.length && <>
            <div className="settings-body first-use"><h3>准备本机工作区</h3>
              <p className="caption">本机后端已连接。可在这里配置 Codex，或在设置中选择其他可用引擎。</p>
              <CodexAccounts changed={refresh}/>
            </div>
          </>}
          {!!projectHosts.length && !projects.busy && !projects.items.length && <button onClick={openProject}><FolderPlus size={15}/>新建项目</button>}
          {sessions.busy || (!directory && discovering) ? <Status/> :
          start ? <button className="primary" onClick={start}><Plus size={16}/>新建会话</button> :
          <span>{!active.length ? '未连接所选设备' : '设备没有开放创建权限'}</span>}</div>}
    </main>
    {point && menuDevice && !menuDevice.readOnly && <SessionMenu point={point} close={hideMenu} busy={creating} archived={archive}
      pinned={pins.has(point.session.id)} manage={menuDevice.tasks} sharedPin={!menuDevice.demo && !!point.session.logicalSessionId && point.session.sessionPurpose !== 'coordinationShadow'} run={menuAction}/>}
    {change && owner(change.session.id) && !owner(change.session.id)?.readOnly && <ChangeDialog {...change} close={() => prompt(undefined)} submit={applyChange}/>}
    {center && localCollaboration && <Suspense fallback={<Status/>}><CollaborationCenter key={localCollaboration.scope}
      scope={localCollaboration.scope} sessions={sessions.items} close={()=>showCenter(false)}
      open={row=>{showCenter(false);setArchive(false);searching(false);choose(row)}}/></Suspense>}
    {management && <ProjectSettings {...management} projects={manageable} devices={active} refresh={refresh} close={()=>manage(undefined)}/>}
    {newProject && <NewProject devices={projectHosts} pending={pendingProject} remember={rememberProject}
      close={() => showProject(false)} created={(device,p) => {
      showProject(false)
      const item = projectRow(device,p)
      if (owner(item.id)) projects.include(item)
      setArchive(false)
      searching(false)
    }}/>}
    {chatPicker && <Modal label="选择聊天设备" close={() => pickDevice(false)}>
      {chatDevices.map(d => <button key={d.scope} onClick={() => { pickDevice(false); setCreation({ scope: d.scope }) }}>{d.name}</button>)}
    </Modal>}
    {creation && <Create target={creation} changeTarget={setCreation} devices={active} projects={projects.items}
      bots={bots.items} close={() => setCreation(undefined)} submit={create}
      retry={attempt.current?.scope === creation.scope && attempt.current.draft.parentLogicalSessionId ===
        (creation.parent ? rawID(creation.parent.id) : undefined) && (!creation.roleId || creation.roleId === attempt.current.draft.agentId) && attempt.current.draft.projectId ===
        (creation.project ? rawID(creation.project.id) : null) ? attempt.current : undefined}/>}
    {notice && createPortal(<div className={cn('notification', notice.phase)} role={notice.phase === 'error' ? 'alert' : 'status'}>
      <span>{notice.text}</span>
      {!creating && <IconButton label="关闭通知" onClick={() => notify(undefined)}><X size={14}/></IconButton>}
    </div>, document.body)}
  </section>
}
