import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Popover } from '@base-ui/react/popover'
import { Check, CircleAlert, Layers, Monitor, RefreshCw, Settings, Square, SquareCheck } from 'lucide-react'
import { DeviceBadge } from '../../ui/DeviceBadge'
import { includes, toggleDevice, type Device, type Directory, type Selection } from '../../../bridge/devices'
import { cn, Field, IconButton } from '../../ui/common'

const notices = {
  discovery: '设备列表暂不可用，正在恢复连接。',
  authorization: '配对授权已失效，请在设备接入中重新配对。',
  preference: '本次选择已生效，但未能保存到此客户端。'
}
function useDirectory(scope: string) {
  const [directory, set] = useState<Directory>()
  const [busy, pending] = useState(false)
  const [error, fail] = useState('')
  const [revision, bump] = useState(0)
  const version = useRef(0)
  const load = useCallback(async (selection?: Selection, rediscover = true) => {
    const token = ++version.current
    pending(true)
    if (selection !== undefined) set(prev => prev && { ...prev, selection })
    fail('')
    try {
      const next = selection === undefined ? await window.desktop.directory(scope, rediscover)
        : await window.desktop.selectDevices(scope, selection)
      if (token !== version.current) return
      set(next)
      if (selection === undefined && rediscover) bump(v => v + 1)
    } catch {
      if (token === version.current) {
        set(undefined)
        fail('暂时无法读取设备，正在恢复连接。')
      }
    } finally { if (token === version.current) pending(false) }
  }, [scope])
  const refresh = useCallback(() => void load(), [load])
  useEffect(() => {
    refresh()
    window.addEventListener('online', refresh)
    const off = window.desktop.onEvent(e => { if (e.kind === 'directoryChanged') void load(undefined, false) })
    return () => { version.current++; window.removeEventListener('online', refresh); off() }
  }, [refresh, load])
  const selected = useMemo(() => directory?.devices.filter(row => includes(directory.selection, row.id)) ?? [], [directory])
  const retryDelay = useRef(2000)
  useEffect(() => {
    if (busy || directory?.error === 'authorization') return
    if (!error && directory?.error !== 'discovery' && !selected.some(row => !row.online && !row.deferred)) {
      retryDelay.current = 2000
      return
    }
    const timer = window.setTimeout(() => {
      retryDelay.current = Math.min(60000, retryDelay.current * 2)
      refresh()
    }, retryDelay.current)
    return () => window.clearTimeout(timer)
  }, [busy, directory, selected, error, refresh])
  const active = useMemo(() => selected.filter(row => row.online), [selected])
  const issue = error || (directory?.error ? notices[directory.error] : '')
  const direct = selected.find(d => d.kind === 'demo' || d.kind === 'direct')
  const remote = selected.some(d => d.kind === 'workspace' || d.kind === 'projects')
  return { directory, busy, issue, load, refresh, selected, active, direct, remote, revision }
}

const Devices = createContext<ReturnType<typeof useDirectory> | null>(null)
export function DeviceProvider({ scope, children }: { scope: string; children: ReactNode }) {
  const directory = useDirectory(scope)
  return <Devices.Provider value={directory}>{children}</Devices.Provider>
}
export function useDevices() { return useContext(Devices)! }

export function deviceDetail(d: Device) {
  if (d.deferred) return '选择后连接'
  if (!d.online) return '设备离线'
  if (d.kind === 'demo') return '示例数据 · 未连接主机'
  if (d.local) return '本机工作区'
  if (d.kind === 'projects') return '仅读取项目目录'
  if (d.readOnly) return '只读 · 仅提供列表'
  return d.kind === 'direct' ? '局域网直连' : '共享工作区'
}

function usePickerState() {
  const [query, search] = useState('')
  const [open, show] = useState(false)
  return { query, search, open, show }
}
export function DeviceSelector({ folded, manage }: { folded: boolean; manage: () => void }) {
  const { directory, load, issue, busy, refresh, selected } = useDevices()
  const { query, search, open, show } = usePickerState()
  const devices = directory?.devices ?? []
  const selection = directory?.selection ?? null
  const all = devices.map(row => row.id)
  const count = selection?.length ?? devices.length
  // GlobalDeviceSelector.preview reserves the fourth icon for overflow. IDs
  // from a saved selection can arrive before the corresponding directory rows.
  const preview = selected.slice(0, count > 4 ? 3 : count)
  const remaining = count - preview.length
  const size = preview.length + Number(remaining > 0)
  const side = (folded ? 28 : 46) * (size === 1 ? 0.68 : size === 2 ? 0.50 : 0.39)
  const problem = !!issue || selected.some(d => !d.online && !d.deferred)
  const value = !count ? busy ? '正在加载设备…' : '暂未发现设备' :
    selection ? (count === 1 && preview[0] ? preview[0].name : '已选择 ' + count + ' 台设备') : '全部设备，共 ' + count + ' 台'
  const term = query.trim().toLocaleLowerCase()
  const matches = devices.filter(d => !term || (d.name + ' ' + deviceDetail(d)).toLocaleLowerCase().includes(term))
  return <Popover.Root open={open} onOpenChange={on => { show(on); if (!on) search('') }}>
    <Popover.Trigger className="device-trigger" aria-label="筛选设备" aria-description={value + (problem ? '，设备连接异常' : '')} title={value}>
      <span className="device-stack" data-count={size} aria-hidden="true">
        {preview.map(device => <DeviceBadge key={device.id} id={device.id} icon={device.deviceIcon} side={side}/>)}
        {remaining > 0 && preview.length > 0 && <span className="device-more" style={{width:side,height:side}}>+{remaining}</span>}
        {!preview.length && (remaining ? <CircleAlert size={17}/> : <Monitor size={17}/>)}
      </span>
      {problem && <CircleAlert className="device-warning" size={14} aria-hidden="true"/>}
    </Popover.Trigger>
    <Popover.Portal><Popover.Positioner className="toolbar-layer" side={folded ? 'bottom' : 'top'} sideOffset={8} align={folded ? 'start' : 'end'}>
      <Popover.Popup className="toolbar-popup device-picker" aria-label="筛选设备">
        <div className="picker-title"><strong>筛选设备</strong>
          <IconButton label="管理设备" onClick={() => { show(false); search(''); manage() }}><Settings size={15}/></IconButton>
          <IconButton label="刷新设备" disabled={busy} onClick={refresh}><RefreshCw size={14}/></IconButton>
          <button onClick={() => { show(false); search('') }}>完成</button>
        </div>
        <Field value={query} onChange={search} label="搜索设备" autoFocus/>
        {issue && <small className="warning" role="alert">{issue}</small>}
        <button className="all-devices" disabled={busy} aria-pressed={!selection} onClick={() => void load(null)}>
          <Layers size={15}/>全部设备{!selection && <Check size={14}/>}
        </button>
        <div className="device-list scroller" aria-busy={busy}>
          {!matches.length && <p className="muted">{busy ? '正在加载设备…' : devices.length ? '没有匹配的设备' : '暂未发现设备'}</p>}
          {matches.map(d => {
            const on = includes(selection, d.id)
            const Mark = on ? SquareCheck : Square
            return <div className="device-choice" key={d.id}>
              <button aria-pressed={on} disabled={busy} title={d.name + ' · ' + deviceDetail(d)}
                onClick={() => void load(toggleDevice(selection, d.id, all, !directory?.error))}>
                <Mark size={15}/><DeviceBadge id={d.id} icon={d.deviceIcon}/><span className="clip">{d.name}<small>{deviceDetail(d)}</small></span>
              </button>
              <button disabled={busy} aria-label={'仅选择' + d.name} onClick={() => void load([d.id])}>仅此</button>
            </div>
          })}
        </div>
      </Popover.Popup>
    </Popover.Positioner></Popover.Portal>
  </Popover.Root>
}
export function DeviceNotice() {
  const { issue, selected } = useDevices()
  const details = selected.filter(d => !d.deferred && (!d.online || d.readOnly))
  if (!issue && !details.length) return null
  return <div className={cn('device-notice', issue && 'warning')} role="status">
    {issue}{details.map(d => <p key={d.id}>{d.name} · {deviceDetail(d)}</p>)}
  </div>
}
