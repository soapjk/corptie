import { uiText } from '../../../bridge/locale'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Popover } from '@base-ui/react/popover'
import { Check, CircleAlert, Layers, Monitor, RefreshCw, Settings, Square, SquareCheck } from 'lucide-react'
import { DeviceBadge } from '../../ui/DeviceBadge'
import { includes, toggleDevice, type Device, type Directory, type Selection } from '../../../bridge/devices'
import { cn, Field, IconButton } from '../../ui/common'

const notices = {
  discovery: uiText('设备列表暂不可用，正在恢复连接。', "Device list unavailable. Reconnecting…"),
  authorization: uiText('配对授权已失效，请在设备接入中重新配对。', "Pairing expired. Pair again in Devices."),
  preference: uiText('本次选择已生效，但未能保存到此客户端。', "Selection applied but could not be saved on this client.")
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
        fail(uiText('暂时无法读取设备，正在恢复连接。', "Unable to load devices. Reconnecting…"))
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
  if (d.deferred) return uiText('选择后连接', "Connect on selection")
  if (!d.online) return uiText('设备离线', "Device offline")
  if (d.kind === 'demo') return uiText('示例数据 · 未连接主机', "Sample data · No host")
  if (d.local) return uiText('本机工作区', "Local workspace")
  if (d.kind === 'projects') return uiText('仅读取项目目录', "Project folders only")
  if (d.readOnly) return uiText('只读 · 仅提供列表', "Read-only · Lists only")
  return d.kind === 'direct' ? uiText('局域网直连', "Direct LAN connection") : uiText('共享工作区', "Shared workspace")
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
  const value = !count ? busy ? uiText('正在加载设备…', "Loading devices…") : uiText('暂未发现设备', "No devices found") :
    selection ? (count === 1 && preview[0] ? preview[0].name : uiText('已选择 ', "Selected ") + count + uiText(' 台设备', " devices")) : uiText('全部设备，共 ', "All devices · ") + count + uiText(' 台', " devices")
  const term = query.trim().toLocaleLowerCase()
  const matches = devices.filter(d => !term || (d.name + ' ' + deviceDetail(d)).toLocaleLowerCase().includes(term))
  return <Popover.Root open={open} onOpenChange={on => { show(on); if (!on) search('') }}>
    <Popover.Trigger className="device-trigger" aria-label={uiText("筛选设备", "Filter devices")} aria-description={value + (problem ? uiText('，设备连接异常', ", connection issue") : '')} title={value}>
      <span className="device-stack" data-count={size} aria-hidden="true">
        {preview.map(device => <DeviceBadge key={device.id} id={device.id} icon={device.deviceIcon} side={side}/>)}
        {remaining > 0 && preview.length > 0 && <span className="device-more" style={{width:side,height:side}}>+{remaining}</span>}
        {!preview.length && (remaining ? <CircleAlert size={17}/> : <Monitor size={17}/>)}
      </span>
      {problem && <CircleAlert className="device-warning" size={14} aria-hidden="true"/>}
    </Popover.Trigger>
    <Popover.Portal><Popover.Positioner className="toolbar-layer" side={folded ? 'bottom' : 'top'} sideOffset={8} align={folded ? 'start' : 'end'}>
      <Popover.Popup className="toolbar-popup device-picker" aria-label={uiText("筛选设备", "Filter devices")}>
        <div className="picker-title"><strong>{uiText("筛选设备", "Filter devices")}</strong>
          <IconButton label={uiText("管理设备", "Manage devices")} onClick={() => { show(false); search(''); manage() }}><Settings size={15}/></IconButton>
          <IconButton label={uiText("刷新设备", "Refresh devices")} disabled={busy} onClick={refresh}><RefreshCw size={14}/></IconButton>
          <button onClick={() => { show(false); search('') }}>{uiText("完成", "Done")}</button>
        </div>
        <Field value={query} onChange={search} label={uiText("搜索设备", "Search devices")} autoFocus/>
        {issue && <small className="warning" role="alert">{issue}</small>}
        <button className="all-devices" disabled={busy} aria-pressed={!selection} onClick={() => void load(null)}>
          <Layers size={15}/>{uiText("全部设备", "All devices")}{!selection && <Check size={14}/>}
        </button>
        <div className="device-list scroller" aria-busy={busy}>
          {!matches.length && <p className="muted">{busy ? uiText('正在加载设备…', "Loading devices…") : devices.length ? uiText('没有匹配的设备', "No matching devices") : uiText('暂未发现设备', "No devices found")}</p>}
          {matches.map(d => {
            const on = includes(selection, d.id)
            const Mark = on ? SquareCheck : Square
            return <div className="device-choice" key={d.id}>
              <button aria-pressed={on} disabled={busy} title={d.name + ' · ' + deviceDetail(d)}
                onClick={() => void load(toggleDevice(selection, d.id, all, !directory?.error))}>
                <Mark size={15}/><DeviceBadge id={d.id} icon={d.deviceIcon}/><span className="clip">{d.name}<small>{deviceDetail(d)}</small></span>
              </button>
              <button disabled={busy} aria-label={uiText('仅选择', "Only select ") + d.name} onClick={() => void load([d.id])}>{uiText("仅此", "Only")}</button>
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
