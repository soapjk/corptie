import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Popover } from '@base-ui/react/popover'
import { Check, ChevronDown, Layers, Monitor, Network, RefreshCw, Square, SquareCheck } from 'lucide-react'
import { includes, toggleDevice, type Device, type Directory, type Selection } from '../../../bridge/devices'
import { cn, Field, IconButton } from '../../ui/common'

const notices = {
  discovery: '共享设备列表暂不可用，已保留选择。请检查直连主机后刷新。',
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
        fail('无法读取设备，请重试。')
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
  if (!d.online) return '连接中断，请刷新重试'
  if (d.kind === 'demo') return '示例数据 · 未连接主机'
  if (d.kind === 'projects') return '仅读取项目目录'
  if (d.readOnly) return '只读 · 仅提供列表'
  return d.kind === 'direct' ? '局域网直连' : '共享工作区'
}
function Symbol({ device }: { device: Device }) {
  const Icon = device.kind === 'direct' || device.kind === 'demo' ? Monitor : Network
  return <Icon size={13} aria-hidden="true"/>
}

function usePickerState() {
  const [query, search] = useState('')
  const [open, show] = useState(false)
  return { query, search, open, show }
}
// Keep a management page's picker alive across transitions between its
// capability notice and live inventory. Never retain the old inventory.
const Picker = createContext<ReturnType<typeof usePickerState> | null>(null)
export function DevicePickerScope({ children }: { children: ReactNode }) {
  return <Picker.Provider value={usePickerState()}>{children}</Picker.Provider>
}
export function DeviceSelector() {
  const { directory, load, issue, busy, refresh, selected } = useDevices()
  const local = usePickerState()
  const { query, search, open, show } = useContext(Picker) ?? local
  const devices = directory?.devices ?? []
  const selection = directory?.selection ?? null
  const all = devices.map(row => row.id)
  const count = selection?.length ?? devices.length
  const value = selection ? '已选择 ' + count + ' 台设备' : '全部设备，共 ' + count + ' 台'
  const term = query.trim().toLocaleLowerCase()
  const matches = devices.filter(d => !term || (d.name + ' ' + deviceDetail(d)).toLocaleLowerCase().includes(term))
  return <Popover.Root open={open} onOpenChange={on => { show(on); if (!on) search('') }}>
    <Popover.Trigger className="device-trigger" aria-label="筛选设备" aria-description={value} title={value}>
      <span className="device-stack">{selected.slice(0,3).map(device =>
        <span key={device.id}><Symbol device={device}/></span>)}{!selected.length && <Monitor size={13}/>}</span>
      {count || (busy ? '…' : 0)}<ChevronDown size={11}/>
    </Popover.Trigger>
    <Popover.Portal><Popover.Positioner className="toolbar-layer" sideOffset={6} align="start">
      <Popover.Popup className="toolbar-popup device-picker" aria-label="筛选设备">
        <div className="picker-title"><strong>筛选设备</strong>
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
                <Mark size={15}/><Symbol device={d}/><span className="clip">{d.name}<small>{deviceDetail(d)}</small></span>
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
  const { issue, refresh, selected, busy } = useDevices()
  const details = selected.filter(d => !d.deferred && (!d.online || d.readOnly))
  if (!issue && !details.length) return null
  return <div className={cn('device-notice', issue && 'warning')} role="status">
    {issue}{details.map(d => <p key={d.id}>{d.name} · {deviceDetail(d)}</p>)}
    {(issue || selected.some(d => !d.online)) && <button disabled={busy} onClick={refresh}>刷新设备</button>}
  </div>
}
