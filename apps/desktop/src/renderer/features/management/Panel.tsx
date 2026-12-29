import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Popover } from '@base-ui/react/popover'
import { ChevronDown, CircleCheck, CircleAlert, RefreshCw, X } from 'lucide-react'
import type { Listing } from '../../../bridge/api'
import { cn, explain, IconButton, Modal, Status, useLoad } from '../../ui/common'
import { Boundary, useSidebar } from '../../app/Sidebar'
import { scoped, type Device } from '../../../bridge/devices'

const labels: Record<string,string> = { active: '启用中', ready: '就绪', available: '可用', disabled: '未启用',
  unavailable: '不可用', failed: '执行失败', running: '执行中', completed: '已完成', error: '异常', cancelled: '已取消',
  expired: '已过期', claimed: '准备执行', queued: '排队中', succeeded: '成功', pending: '等待中', skipped: '已跳过',
  delivered: '已交付', approved: '已批准', draft: '草稿', kept: '已保留', archived: '已归档', missing: '不可用',
  integrated: '已合并', blocked: '已阻止', conflicted: '存在冲突', needs_review: '待检查', succeeded_with_warnings: '完成，有警告' }
export function label(status?: string) { return status ? labels[status] ?? status : '' }
export function date(value?: string) {
  return value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—'
}
export function Panel({ name, refresh, tools, navigation, children }: {
  name: string; refresh?: () => void; tools?: ReactNode; navigation: ReactNode; children: ReactNode
}) {
  const { folded } = useSidebar()
  const [open, show] = useState(false)
  const category = name === '设置' ? '分类' : name === 'Worktree' ? '仓库' : name === '自动化' ? '计划' : '资源'
  const label = name === '设置' ? '设置分类' : '选择' + category
  const header = <header className={folded ? 'compact-tools' : 'panel-tools'}>
    {folded ? <Popover.Root open={open} onOpenChange={show}>
      <Popover.Trigger className="category-trigger" aria-label={label}>{category}<ChevronDown size={13}/></Popover.Trigger>
      <Popover.Portal><Popover.Positioner sideOffset={6} align="start" className="toolbar-layer">
        <Popover.Popup className="toolbar-popup panel-picker" aria-label={label}
          onClick={e => { if ((e.target as Element).closest('.nav-row')) show(false) }}>
          {navigation}
        </Popover.Popup>
      </Popover.Positioner></Popover.Portal>
    </Popover.Root> : <h2>{name}</h2>}
    <div className="manage-actions">{tools}
      {refresh && <IconButton label="刷新" onClick={refresh}><RefreshCw size={15}/></IconButton>}
    </div>
  </header>
  return <div className="manage">
    {folded ? header : <aside>{header}{navigation}</aside>}
    <Boundary name={name + '侧栏'}/>
    <main>{children}</main>
  </div>
}
export function Confirm({ title, confirm, close, children }: { title: string; confirm: () => void; close: () => void; children: ReactNode }) {
  return <Modal label={title} close={close}>
    <p className="confirm-summary">{children}</p>
    <footer><button onClick={close}>返回</button><button className="primary" onClick={() => { close(); confirm() }}>确认{title}</button></footer>
  </Modal>
}
export function useOperation() {
  const [notice, set] = useState<{ status: 'busy' | 'success' | 'error'; text: string }>()
  const lock = useRef(false)
  useEffect(() => {
    if (notice?.status !== 'success') return
    const timer = window.setTimeout(() => set(undefined), 5000)
    return () => clearTimeout(timer)
  }, [notice])
  async function run(text: string, action: () => Promise<string>, refresh?: () => void) {
    if (lock.current) return
    lock.current = true
    set({ status: 'busy', text })
    try { set({ status: 'success', text: await action() }) }
    catch (error) { set({ status: 'error', text: explain(error) }) }
    finally { lock.current = false; refresh?.() }
  }
  const notification = notice && createPortal(<div className={cn('notification', notice.status)} role={notice.status === 'error' ? 'alert' : 'status'}>
    {notice.status === 'success' ? <CircleCheck size={16}/> : notice.status === 'error' && <CircleAlert size={16}/>}
    <span>{notice.text}</span>{notice.status === 'error' && <IconButton label="关闭通知" onClick={() => set(undefined)}><X/></IconButton>}
  </div>, document.querySelector('.manage-notices') ?? document.body)
  return { busy: notice?.status === 'busy', run, notification }
}
export type Operation = ReturnType<typeof useOperation>

export function usePages<T extends { id: string }, P extends Listing<T> = Listing<T>>(load: (cursor: string | null) => Promise<P>, key: string) {
  const [page, change] = useState<{ key: string; cursor: string; rows: T[] }>()
  const current = page?.key === key ? page : undefined
  useEffect(() => { change(prev => prev && prev.key !== key ? undefined : prev) }, [key])
  const cursor = current?.cursor ?? null
  const [count, retry] = useState(0)
  const { value, error } = useLoad(() => load(cursor), JSON.stringify([key, cursor, count]))
  const rows = new Map((current?.rows ?? []).map(item => [item.id, item]))
  value?.items.forEach(item => rows.set(item.id, item as T))
  const items = Array.from(rows.values())
  const footer = !value ? <Status error={error} retry={() => retry(n => n + 1)}/> :
    value.nextCursor && value.nextCursor !== cursor ? <button type="button" className="more" onClick={() => change({ key, cursor: value.nextCursor!, rows: items })}>加载更多</button> : null
  return { items, footer, value }
}

type DevicePage<T> = {
  items: T[]; cursor?: string | null; pending?: boolean; error?: string; canCreate?: boolean
}

// Each principal owns its cursor and result. A directory change invalidates
// removed grants immediately without blocking one device on another's reply.
export function useDevicePages<T extends { id: string }>(hosts: Device[], query: string,
  load: (scope: string, cursor: string | null) => Promise<Listing<T> & { canCreate?: boolean }>) {
  const [pages, set] = useState(new Map<string, DevicePage<T>>())
  const current = useRef(new Map<string, symbol>())
  const key = (scope: string) => JSON.stringify([query, scope])
  const source = hosts.map(host => key(host.scope))
  function fetchPage(scope: string, previous?: DevicePage<T>) {
    const id = key(scope)
    const token = Symbol()
    current.current.set(id, token)
    const update = (page: DevicePage<T>) => {
      if (current.current.get(id) === token) set(old => new Map(old).set(id, page))
    }
    const items = previous?.items ?? []
    update({ ...previous, items, pending: true, error: undefined })
    const cursor = previous?.cursor ?? null
    void load(scope, cursor).then(value => {
      const rows = new Map(items.map(row => [row.id, row]))
      value.items.forEach(row => rows.set(row.id, row))
      update({ items: [...rows.values()], cursor: value.nextCursor === cursor ? null : value.nextCursor,
        canCreate: value.canCreate })
    }, error => update({ items: [], error: explain(error) }))
  }
  useEffect(() => () => current.current.clear(), [])
  useEffect(() => {
    for (const id of current.current.keys()) if (!source.includes(id)) current.current.delete(id)
    set(old => new Map([...old].filter(([id]) => source.includes(id))))
    for (const host of hosts) if (!current.current.has(key(host.scope))) fetchPage(host.scope)
  }, [JSON.stringify(source)])
  const entries = hosts.map(host => ({ host, page: pages.get(key(host.scope)) }))
  const items = entries.flatMap(({ host, page }) => (page?.items ?? []).map(row => ({
    row, host, key: scoped(host.scope, row.id)
  })))
  const footer = entries.map(({ host, page }) => <div key={host.scope}>
    {page?.error ? <Status error={host.name + ' · ' + page.error} retry={() => fetchPage(host.scope)}/> :
      !page || page.pending ? <Status/> :
      page.cursor && <button type="button" className="more" onClick={() => fetchPage(host.scope, page)}>加载更多 · {host.name}</button>}
  </div>)
  return { items, footer, value: entries.every(e => e.page && !e.page.pending) && entries.some(e => !e.page?.error),
    creators: entries.filter(e => e.page?.canCreate && !e.host.readOnly).map(e => e.host) }
}
