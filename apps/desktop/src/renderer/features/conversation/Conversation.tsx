import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso'
import { ArrowDown, ArrowUpRight, ChevronDown, GitBranch, Pin, SquareArrowOutUpRight, WifiOff } from 'lucide-react'
import { rawID } from '../../../bridge/devices'
import type { Message, Project, Session } from '../../../bridge/api'
import { Badge, cn, explain, IconButton, Lights, Status } from '../../ui/common'
import { ProjectMarkers } from '../console/ProjectMarkers'
import { docked } from '../console/layout'
import { Inspector } from './Inspector'
import { Composer } from './Composer'
import { MessageRow, type Insert } from './MessageRow'
import { useFloatingState } from './useFloatingState'
import { useFeed } from './useFeed'
import type { View } from './timeline'

const reading = new Map<string, string>()
const rowKey = (_: number, row: Message) => row.id
const Footer = () => <div style={{ height: 16 }}/>
const components = { Footer }
const Timeline = memo(function Timeline({ data, load, jump, atEnd, handle, location, insert }: {
  data: View; load: () => void; jump?: string; atEnd: (v: boolean) => void;
  handle: React.RefObject<VirtuosoHandle | null>; location: string; insert: Insert
}) {
  const bottom = useRef(true)
  const seed = useRef(jump ?? reading.get(location))
  const [start] = useState(() => seed.current ? data.items.findIndex(m => m.id === seed.current) : -1)
  const live = data.live && !data.isolated
  const { collaboration, cancelQueued } = data.actions
  const render = useCallback((_: number, row: Message) =>
    <MessageRow id={data.sessionId} row={row} focused={row.id === jump} insert={insert} live={live}
      collaboration={!!collaboration} cancelQueued={!!cancelQueued}/>, [data.sessionId, jump, insert, live, collaboration, cancelQueued])
  const updateBottom = useCallback((v: boolean) => {
    bottom.current = v
    atEnd(v)
    if (v && !data.isolated) reading.delete(location)
  }, [atEnd, data.isolated, location])
  return <Virtuoso ref={handle} data={data.items} firstItemIndex={data.first} computeItemKey={rowKey}
    initialTopMostItemIndex={start < 0 ? { index: 'LAST', align: 'end' } : { index: start, align: jump ? 'center' : 'start' }}
    startReached={() => { if (!data.isolated) load() }} components={components} itemContent={render}
    atBottomThreshold={36} atBottomStateChange={updateBottom} followOutput={v => v && !data.isolated ? 'auto' : false}
    rangeChanged={range => {
      const m = data.items[range.startIndex - data.first]
      if (!bottom.current && m && !data.isolated) reading.set(location, m.id)
    }}
    totalListHeightChanged={() => {
      if (bottom.current && !data.isolated) handle.current?.autoscrollToBottom()
    }}
    className="timeline" increaseViewportBy={180} defaultItemHeight={80}/>
})

export const Conversation = memo(function Conversation({ item, project, projects, sessions, demo, scope, floating = false, anchor, openFloating, floatingDone, updateRow }: {
  item: Session; project: Project; projects?: Project[]; sessions?: Session[]; demo: boolean; scope: string; floating?: boolean
  openFloating?: boolean; floatingDone?: (error?: string) => void
  updateRow?: (id: string, transform: (row: Session) => Session) => void
  anchor?: { session: string; id: string; nonce: number }
}) {
  const { data, earlier, error, jump, resume, retry, quick } = useFeed(item.id, scope, anchor)
  const ref = useRef<HTMLDivElement>(null)
  const [atEnd, setEnd] = useState(true)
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
  const [pinned, pin] = useState(false)
  const [detail, expand] = useState(false)
  const [dock, setDock] = useState<boolean>()
  const drag = useRef<{ x: number; open: boolean } | null>(null)
  const handle = useRef<VirtuosoHandle>(null)
  const composer = useRef<Insert>(null)
  const insert = useCallback<Insert>((text, quote) => composer.current?.(text, quote), [])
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
  useEffect(() => {
    if (!data?.isolated || !jump) return
    const i = data.items.findIndex(m => m.id === jump)
    if (i >= 0) handle.current?.scrollToIndex({ index: i, align: 'center' })
  }, [jump, data?.isolated])
  return <div className={cn('thread', detail && 'details-open', detail && dock && 'docked')} ref={ref}>
    <div className="lane">
      <header className="thread-top">
        {floating && document.documentElement.dataset.platform !== 'win32' && <Lights/>}
        <div className="title-block">
          <h2 className="clip">{item.title}</h2>
          <div className="crumb"><Badge project={project} small/><span className="clip">{project.name}</span>
            <ProjectMarkers project={project} device={item.device}/></div>
        </div>
        <div className="thread-actions">
          {demo && !floating && <span className="demo">本地演示</span>}
          {floating ? <IconButton label="窗口置顶" aria-pressed={pinned} onClick={async () => pin(await window.desktop.windowAction('pin'))}><Pin size={15}/></IconButton> :
            <IconButton disabled={!data || isDetached == null} label={isDetached ? '关闭悬浮窗' : '开启悬浮窗'}
              onClick={() => isDetached ? void window.desktop.floatingState(item.id, 'close').catch(e => floatingDone?.(explain(e))) : void detach()}><SquareArrowOutUpRight size={16}/></IconButton>}
        </div>
      </header>
      {!data ? <Status error={error} retry={retry}/> : <>
        {(error || data.error) && <div className="feed-error" role="alert">{!data.live && <WifiOff size={14}/>}{error || data.error}
          {!data.live || error ? <button onClick={retry}>重新加载</button> : null}</div>}
        <div className="history">
          {!data.items.length ? <div className="empty"><Badge project={project}/><h2>开始对话</h2><span>在下方输入第一条消息</span></div> :
            <Timeline key={data.isolated ? 'result-' + jump : 'latest'} data={data} load={earlier} jump={jump} location={location} insert={insert} atEnd={setEnd} handle={handle}/>}
          {data.isolated ? <button className="jump" onClick={latest}><ArrowDown size={14}/>返回最新会话</button> :
            !atEnd && <IconButton className="jump jump-icon" label="回到底部" onClick={latest}><ArrowDown size={14}/></IconButton>}
        </div>
        <Composer ref={composer} projects={projects ?? [project]} sessions={sessions ?? []} feed={data} quick={quick} demo={demo} sent={latest}/>
      </>}
    </div>
    {!floating && <>
      <div className="detail-edge" role="separator" tabIndex={0} aria-label="会话详情分隔线" title="向左拖动查看会话详情"
        aria-orientation="vertical" aria-valuenow={detail ? 1 : 0} aria-valuemin={0} aria-valuemax={1}
        onPointerDown={e => { drag.current = { x: e.clientX, open: detail }; e.currentTarget.setPointerCapture(e.pointerId) }}
        onPointerMove={e => { if (drag.current) {
          const dx = e.clientX - drag.current.x
          expand(Math.abs(dx) < 24 ? drag.current.open : dx < 0)
        } }}
        onPointerUp={() => { drag.current = null }}
        onPointerCancel={() => { if (drag.current) expand(drag.current.open); drag.current = null }}
        onKeyDown={e => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') expand(e.key === 'ArrowLeft') }}/>
      <aside className="details" inert={!detail}>
        <h2>会话详情</h2>
        <section><Badge project={project}/><h3>{project.name}</h3><span>{item.title}</span>{item.device && <span>{item.device.name}</span>}</section>
        <section><h3>当前状态</h3><span>{!data?.live ? '连接中' : data.active ? '运行中' : '空闲'}</span>
          <span>{data?.actions.provider}</span><span>{data?.actions.model}</span>
          {project.maintenanceBranch && <span><GitBranch size={13}/> 目标分支 · {project.maintenanceBranch}</span>}</section>
        <section><h3>已加载消息</h3><span>{data?.items.length ?? 0} 条</span>
          {data?.before && <button onClick={earlier}><ChevronDown size={14}/>加载更早的消息</button>}
          <button onClick={latest}><ArrowUpRight size={14}/>回到最新消息</button></section>
        {detail && data && <Inspector id={item.id}/>}
      </aside>
    </>}
  </div>
})
