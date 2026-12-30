import { uiText } from '../../../bridge/locale'
import { sounds, type SoundChoice, type CompletionSound } from '../../../bridge/sounds'
import { baseline } from '../../app/baseline'
import { SessionActions } from './SessionActions'
import { lazy, Suspense, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso'
import { ArrowDown, ArrowUpRight, CircleDot, Check, ChevronDown, GitBranch, PanelRight, PanelRightClose, Pin, X, SquareArrowOutUpRight, WifiOff } from 'lucide-react'
import { rawID } from '../../../bridge/devices'
import type { Project, Session } from '../../../bridge/api'
import { Badge, cn, explain, IconButton, Lights, Status } from '../../ui/common'
import { menuTrigger, type MenuPoint } from '../console/SessionMenu'
import { ProjectMarkers } from '../console/ProjectMarkers'
import { docked } from '../console/layout'
import { Inspector } from './Inspector'
import { Composer } from './Composer'
import { MessageRow, type Insert } from './MessageRow'
import { useFloatingState } from './useFloatingState'
import { useFeed } from './useFeed'
import type { View } from './timeline'
import { activityRows, type ActivityRow } from './activity'
import { ActivityLine } from './ActivityLine'

const ContextPanel = lazy(() => import('./ContextPanel'))
const reading = new Map<string, string>()
const rowKey = (_: number, row: ActivityRow) => row.key
const Footer = () => <div style={{ height: 16 }}/>
const components = { Footer }
const floatingComponents = { Footer, Header: () => <div className="floating-inset" aria-hidden="true"/> }
const Timeline = memo(function Timeline({ floating,canManage, data, load, jump, atEnd, handle, location, insert }: {
  floating:boolean; canManage:boolean; data: View; load: () => void; jump?: string; atEnd: (v: boolean) => void;
  handle: React.RefObject<VirtuosoHandle | null>; location: string; insert: Insert
}) {
  const bottom = useRef(true)
  const seed = useRef(jump ?? reading.get(location))
  const [choices, choose] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  const toggle = useCallback((key: string, open: boolean) => {
    bottom.current = false
    choose(previous => new Map(previous).set(key, open))
  }, [])
  const rows = useMemo(() => activityRows(data.items, data.active, choices, jump),
    [data.items, data.active, choices, jump])
  const [start] = useState(() => {
    if (!seed.current) return -1
    const hit = rows.findIndex(r => r.source === seed.current && (r.kind === 'action' || r.kind === 'message'))
    return hit >= 0 ? hit : rows.findIndex(r => r.source === seed.current)
  })
  // Virtuoso needs the number of visible rows prepended, including a run
  // which spans both pages. Expanding an existing group is not a prepend.
  const anchor = useRef({ first: data.first, index: data.first, head: rows[0]?.key })
  const previous = anchor.current
  const first = data.first < previous.first
    ? previous.index - Math.max(0, rows.findIndex(r => r.key === previous.head))
    : data.first > previous.first ? data.first : previous.index
  useLayoutEffect(() => { anchor.current = { first: data.first, index: first, head: rows[0]?.key } }, [data.first, first, rows])
  const live = data.live && !data.isolated
  const { collaboration, cancelQueued, withdraw, deleteUnreceived, changeRoute } = data.actions
  const render = useCallback((_: number, entry: ActivityRow) => entry.kind === 'message'
    ? <MessageRow withdraw={withdraw} deleteUnreceived={deleteUnreceived} changeRoute={changeRoute} canManage={canManage} id={data.sessionId} row={entry.row} focused={entry.source === jump} insert={insert} live={live}
        collaboration={!!collaboration} cancelQueued={!!cancelQueued}/>
    : <ActivityLine item={entry} live={live} toggle={toggle} focused={entry.kind === 'action' && entry.source === jump}/>,
    [canManage, data.sessionId, jump, insert, live, collaboration, cancelQueued, toggle, withdraw, deleteUnreceived, changeRoute])
  const updateBottom = useCallback((v: boolean) => {
    bottom.current = v
    atEnd(v)
    if (v && !data.isolated) reading.delete(location)
  }, [atEnd, data.isolated, location])
  return <Virtuoso ref={handle} data={rows} firstItemIndex={first} computeItemKey={rowKey}
    initialTopMostItemIndex={start < 0 ? { index: 'LAST', align: 'end' } : { index: start, align: jump ? 'center' : 'start' }}
    startReached={() => { if (!data.isolated) load() }} components={floating ? floatingComponents : components} itemContent={render}
    atBottomThreshold={36} atBottomStateChange={updateBottom} followOutput={v => v && bottom.current && !data.isolated ? 'auto' : false}
    rangeChanged={range => {
      const m = rows[range.startIndex - first]
      if (!bottom.current && m && !data.isolated) reading.set(location, m.source)
    }}
    totalListHeightChanged={() => {
      if (bottom.current && !data.isolated) handle.current?.autoscrollToBottom()
    }}
    className="timeline" increaseViewportBy={180} defaultItemHeight={80}/>
})

function SessionTitle({ item,menu }: { item:Session; menu?:(point:MenuPoint)=>void }) {
  const {title} = item
  const [result, set] = useState('')
  const timer = useRef<number>(0)
  useEffect(() => () => clearTimeout(timer.current), [])
  async function copy() {
    try { await window.desktop.copy(title); set(uiText('已复制', "Copied")) }
    catch { set(uiText('复制失败', "Copy failed")) }
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => set(''), 1400)
  }
  return <h2 className="clip"><button className="copy-title" aria-label={uiText("复制会话标题", "Copy session title")} {...menuTrigger(item,menu)} title={title} onClick={copy}>
    <span className="clip">{title}</span>
    {result && <small role="status">{result === uiText('已复制', "Copied") && <Check size={12}/>}{result}</small>}
  </button></h2>
}

export const Conversation = memo(function Conversation({ menu,initiallyPinned,chooseContext, nativeNotifications, localCollaboration, localWorkspaceRecovery, claimFirst, item, project, projects, sessions, demo, scope, floating = false, anchor, openFloating, floatingDone, updateRow }: {
  menu?:(point:MenuPoint)=>void
  initiallyPinned?:boolean
  chooseContext?:(row:Session)=>void
  nativeNotifications?:boolean
  localCollaboration?:boolean
  localWorkspaceRecovery?:boolean
  claimFirst?: (key: string, text: string, files:File[]) => boolean
  item: Session; project: Project; projects?: Project[]; sessions?: Session[]; demo: boolean; scope: string; floating?: boolean
  openFloating?: boolean; floatingDone?: (error?: string) => void
  updateRow?: (id: string, transform: (row: Session) => Session) => void
  anchor?: { session: string; id: string; nonce: number }
}) {
  const [context,configure] = useState(false)
  const { data, earlier, error, jump, resume, retry, quick } = useFeed(item.id, scope, anchor, floating)
  const ref = useRef<HTMLDivElement>(null)
  const [atEnd, setEnd] = useState(true)
  const loaded = data?.items.length ?? 0
  useEffect(() => {
    if (!baseline || floating || !data?.live || data.isolated) return
    baseline.count(scope, loaded)
    const scroller = ref.current?.querySelector('.timeline')
    if (!scroller || loaded < 10000) return
    let frame = 0, previous: number | undefined, scrolling = false
    const tick = (now:number) => {
      frame = 0
      if (!scrolling || !baseline?.accepts(scope)) { previous = undefined; return }
      scrolling = false
      if (previous !== undefined) baseline.scroll(scope, loaded, now - previous)
      previous = now
      frame = requestAnimationFrame(tick)
    }
    const sample = () => {
      if (!baseline?.accepts(scope)) return
      scrolling = true
      if (!frame) frame = requestAnimationFrame(tick)
    }
    const reset = () => { previous = undefined; scrolling = false }
    document.addEventListener('visibilitychange', reset)
    scroller.addEventListener('scroll', sample, { passive: true })
    return () => {
      cancelAnimationFrame(frame)
      scroller.removeEventListener('scroll', sample)
      document.removeEventListener('visibilitychange',reset)
    }
  }, [loaded, data?.live, data?.isolated, floating, scope, jump])
  // Only reflect actual turn transitions in the outline. Streaming deltas
  // keep updating the virtualized timeline without rebuilding the sidebar.
  const active = data?.live && !data.isolated ? !!data.active : undefined
  const running = useRef(false)
  useEffect(() => {
    if (active === undefined || active === running.current) return
    running.current = active
    updateRow?.(item.id, row => active ? { ...row, executionStatus: 'running' } :
      row.executionStatus === 'running' ? { ...row, executionStatus: 'idle' } : row)
  }, [active, item.id, updateRow])
  const through = !floating && data && !data.isolated && atEnd && !anchor ? item.unreadThrough : undefined
  useEffect(() => {
    if (!through || !updateRow) return
    let submitted = false
    const mark = () => {
      if (submitted || !document.hasFocus() || !ref.current?.getClientRects().length) return
      submitted = true
      void window.desktop.acknowledge(item.id, through).then(() =>
        updateRow(item.id, row => row.unreadThrough === through ? { ...row, unread: false, unreadThrough: undefined } : row)).catch(() => { submitted = false })
    }
    const frame = requestAnimationFrame(mark)
    window.addEventListener('focus', mark)
    return () => { cancelAnimationFrame(frame); window.removeEventListener('focus', mark) }
  }, [through, item.id, updateRow])
  const isDetached = useFloatingState(floating ? undefined : item.id)
  const started = useRef(false)
  const detach = useCallback(async () => {
    try {
      const { id, name, maintenanceBranch, maintenanceBranchIsMain } = project
      await window.desktop.float(item.id, item.title, { id: rawID(id), name, maintenanceBranch, maintenanceBranchIsMain })
      floatingDone?.()
    }
    catch (e) { floatingDone?.(explain(e)) }
  }, [item.id, item.title, project, floatingDone])
  useEffect(() => {
    if (!openFloating) { started.current = false; return }
    if (started.current) return
    if (data) { started.current = true; void detach() }
    else if (error) floatingDone?.(error)
  }, [openFloating, !!data, error, detach, floatingDone])
  const [pinned, pin] = useState(!!initiallyPinned)
  const [detail, expand] = useState(false)
  const [dock, setDock] = useState<boolean>()
  const toggle = useRef<HTMLButtonElement>(null)
  const handle = useRef<VirtuosoHandle>(null)
  const composer = useRef<Insert>(null)
  const insert = useCallback<Insert>((text, quote, files) => composer.current?.(text, quote, files), [])
  const location = item.id
  useLayoutEffect(() => {
    if (!ref.current) return
    const observer = new ResizeObserver(([entry]) => {
      const w = entry.contentRect.width
      if (w) setDock(prev => docked(w, prev))
    })
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [])
  const latest = useCallback(() => {
    reading.delete(location)
    if (data?.isolated) resume()
    else handle.current?.scrollToIndex({ index: 'LAST', align: 'end' })
  }, [location, data?.isolated, resume])
  return <div className={cn('thread', detail && 'details-open', detail && dock && 'docked')} ref={ref}>
    <div className="lane">
      <header className="thread-top">
        {floating && <Lights/>}
        <div className="title-block">
          <SessionTitle item={item} menu={menu}/>
          <div className="crumb">
            {!floating && data && <span className={cn('feed-state',data.active && 'active')}>{data.isolated ? uiText('历史', "History") :
              !data.live ? uiText('离线', "Offline") : data.active ? uiText('执行中', "Running") : uiText('空闲', "Idle")}</span>}
            <Badge project={project} small/><span className="clip">{project.name}</span>
            {!floating && <ProjectMarkers project={project} device={item.device}/>}</div>
        </div>
        <div className="thread-actions">
          {demo && !floating && <span className="demo">{uiText("本地演示", "Local demo")}</span>}
          {floating && document.documentElement.dataset.platform === 'win32' && <>
            <IconButton label={uiText("收起为悬浮球", "Collapse to floating button")} onClick={()=>void window.desktop.windowAction('compact')}><CircleDot size={15}/></IconButton>
            <IconButton label={uiText("吸附到最近的屏幕边缘", "Snap to nearest screen edge")} onClick={() => void window.desktop.windowAction('dock')}><PanelRightClose size={15}/></IconButton>
          </>}
          {floating ? <IconButton label={uiText("窗口置顶", "Keep on top")} aria-pressed={pinned} onClick={async () => pin(await window.desktop.windowAction('pin'))}><Pin size={15}/></IconButton> :
            <IconButton disabled={!data || isDetached == null} label={isDetached ? uiText('关闭悬浮窗', "Close floating window") : uiText('开启悬浮窗', "Open floating window")}
              onClick={() => isDetached ? void window.desktop.floatingState(item.id, 'close').catch(e => floatingDone?.(explain(e))) : void detach()}><SquareArrowOutUpRight size={16}/></IconButton>}
          {!floating && <IconButton ref={toggle} label={detail ? uiText('隐藏会话详情', "Hide session details") : uiText('显示会话详情', "Show session details")}
            aria-expanded={detail} aria-controls="session-details" onClick={() => expand(v => !v)}><PanelRight size={16}/></IconButton>}
        </div>
      </header>
      {!data ? <Status error={error} retry={retry}/> : <>
        {(error || data.error) && <div className="feed-error" role="alert">{!data.live && <WifiOff size={14}/>}{error || data.error}
          {!data.live || error ? <button onClick={retry}>{uiText("重新加载", "Reload")}</button> : null}</div>}
        <div className="history">
          {!data.items.length ? <div className="empty"><Badge project={project}/><h2>{uiText("开始对话", "Start a conversation")}</h2><span>{uiText("在下方输入第一条消息", "Enter the first message below")}</span></div> :
            <Timeline floating={floating} canManage={!floating && !demo && item.sessionPurpose !== 'coordinationShadow'} key={data.sessionId + (data.isolated ? '/result-' + jump : '/latest')} data={data} load={earlier} jump={jump} location={location} insert={insert} atEnd={setEnd} handle={handle}/>}
          {data.isolated ? <button className="jump" onClick={latest}><ArrowDown size={14}/>{uiText("返回最新会话", "Return to latest session")}</button> :
            !atEnd && <IconButton className="jump jump-icon" label={uiText("回到底部", "Scroll to bottom")} onClick={latest}><ArrowDown size={14}/></IconButton>}
        </div>
        <Composer floating={floating} claimFirst={claimFirst} ref={composer} projects={projects ?? [project]} sessions={sessions ?? []} feed={data} quick={quick} demo={demo} sent={latest}/>
      </>}
    </div>
    {!floating && <aside className="details" id="session-details" aria-label={uiText("会话详情", "Session Details")} inert={!detail}
      onKeyDown={e => {
        if (e.key === 'Escape' && !e.nativeEvent.isComposing && !e.defaultPrevented) {
          expand(false)
          toggle.current?.focus()
        }
      }}>
        <div className="details-heading"><h2>{uiText("会话详情", "Session Details")}</h2>
          <IconButton label={uiText("关闭会话详情", "Close session details")} onClick={() => { expand(false); toggle.current?.focus() }}><X size={15}/></IconButton>
        </div>
        <section><Badge project={project}/><h3>{project.name}</h3><span>{item.title}</span>{item.device && <span>{item.device.name}</span>}</section>
        <section><h3>{uiText("当前状态", "Current status")}</h3><span>{!data ? error ? uiText('连接失败', "Connection failed") : uiText('连接中', "Connecting") :
          data.isolated ? uiText('历史', "History") : !data.live ? uiText('离线', "Offline") : data.active ? uiText('运行中', "Running") : uiText('空闲', "Idle")}</span>
          <span>{data?.actions.provider}</span><span>{data?.actions.model}</span>
          {detail && nativeNotifications && data && <Mute key={item.id} id={item.id}/>}
          {project.maintenanceBranch && <span><GitBranch size={13}/> {uiText("目标分支 ·", "Target branch ·")} {project.maintenanceBranch}</span>}</section>
        <section><h3>{uiText("已加载消息", "Loaded messages")}</h3><span>{data?.items.length ?? 0} {uiText("条", " messages")}</span>
          {data?.before && <button onClick={earlier}><ChevronDown size={14}/>{uiText("加载更早的消息", "Load earlier messages")}</button>}
          <button onClick={latest}><ArrowUpRight size={14}/>{uiText("回到最新消息", "Latest messages")}</button></section>
        {detail && data?.live && !demo && item.sessionPurpose !== 'coordinationShadow' && <SessionActions recovery={!!localWorkspaceRecovery && !!item.logicalSessionId && item.sessionPurpose!=='temporaryProcessing'} permissions={!!data.actions.permissions && !!item.logicalSessionId} history={!!data.actions.workspaceHistory} local={!!localCollaboration && !!item.logicalSessionId} id={item.id} worker={!!item.workerSessionId}>
          {chooseContext && !floating && !data.isolated && <>
            <button onClick={()=>configure(true)}>{uiText("上下文与引擎", "Context and engine")}</button>
            {context && <Suspense fallback={<span role="status">{uiText("正在打开…", "Opening…")}</span>}>
              <ContextPanel item={item} sessions={sessions ?? []} projects={projects ?? []} choose={chooseContext} close={()=>configure(false)}/>
            </Suspense>}
          </>}
        </SessionActions>}
        {detail && data && <Inspector id={item.id}/>}
    </aside>}
  </div>
})

function Mute({id}:{id:string}) {
  const [muted,show] = useState<boolean>()
  const [tone,selected] = useState<SoundChoice>()
  async function change(sound:CompletionSound,preview=false) {
    setBusy(true);fail('')
    try {selected(await window.desktop.completionSound(id,{sound,preview}))}
    catch(e){fail(explain(e))}
    finally{setBusy(false)}
  }
  const [busy,setBusy] = useState(false)
  const [error,fail] = useState('')
  useEffect(() => {
    let alive = true
    void window.desktop.mute(id).then(value => { if (alive) show(value) }, e => { if (alive) fail(explain(e)) })
    void window.desktop.completionSound(id).then(value=>{if(alive)selected(value)},e=>{if(alive)fail(explain(e))})
    return () => { alive = false }
  },[id])
  return <>
    {muted != null && <button aria-pressed={muted} disabled={busy} onClick={async () => {
      setBusy(true)
      fail('')
      try {
        show(await window.desktop.mute(id,!muted))
        selected(await window.desktop.completionSound(id))
      } catch (e) { fail(explain(e)) } finally { setBusy(false) }
    }}>{muted ? uiText('恢复此会话通知', "Unmute this session") : uiText('本次运行静音此会话', "Mute session until restart")}</button>}
    {tone && <>
      <label>{uiText("完成提示音", "Completion sound")} <select disabled={busy} value={tone.selected}
        onChange={event=>void change(event.target.value as CompletionSound)}>
        {Object.entries(sounds).map(([key,label])=><option key={key} value={key}>{label}</option>)}
      </select></label>
      <button disabled={busy || !tone.enabled || tone.selected==='off'}
        onClick={()=>void change(tone.selected,true)}>{uiText("试听系统通知", "Preview notification")}</button>
      {!tone.enabled && <small>{uiText("要试听，请开启后台完成通知和声音，并取消当前会话静音。", "Enable background completion notifications and sound, then unmute this session.")}</small>}
    </>}
    {error && <small role="alert">{error}</small>}
  </>
}
