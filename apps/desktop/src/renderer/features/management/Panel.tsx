import { uiText, uiLanguage } from '../../../bridge/locale'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { CircleCheck, CircleAlert, X } from 'lucide-react'
import type { Listing } from '../../../bridge/api'
import { cn, explain, IconButton, Modal, Status, useLoad } from '../../ui/common'
import { useOperationResult } from '../../app/Notifications'
import { SidebarSource, useSidebar, type Search, type ViewMode, type Tab, pages } from '../../app/Sidebar'
import { scoped, type Device } from '../../../bridge/devices'

export { label } from '../../ui/status'
export function date(value?: string) {
  return value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString(uiLanguage, { hour12: false }) : '—'
}
export function Panel({ tab, refresh, tools, search, view, navigation, children }: {
  tab: Exclude<Tab, 'console'>; view?: ViewMode; refresh?: () => void; tools?: ReactNode; search?: Search; navigation: ReactNode; children: ReactNode
}) {
  const { folded } = useSidebar()
  const name = pages.find(([id]) => id === tab)![1]
  return <div className="manage">
    <SidebarSource view={view} search={search} primary={tools} refresh={refresh} navigation={folded ? navigation : undefined}/>
    <aside id={'sidebar-' + tab} aria-label={name} hidden={folded}>{!folded && navigation}</aside>
    <main>{children}</main>
  </div>
}
export function PageHeading({ title, icon, children }: { title: string; icon?: ReactNode; children?: ReactNode }) {
  return <header className="page-heading">{icon}<h1 className="clip" title={title}>{title}</h1>{children}</header>
}

export function Confirm({ title, confirm, close, children }: { title: string; confirm: () => void; close: () => void; children: ReactNode }) {
  return <Modal label={title} close={close}>
    <p className="confirm-summary">{children}</p>
    <footer><button onClick={close}>{uiText("返回", "Back")}</button><button className="primary" onClick={() => { close(); confirm() }}>{uiText("确认", "Confirm")}{title}</button></footer>
  </Modal>
}
export function useOperation() {
  const [notice, set] = useState<{ status: 'busy' | 'success' | 'error'; text: string }>()
  useOperationResult(notice?.text, notice?.status)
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
    <span>{notice.text}</span>{notice.status === 'error' && <IconButton label={uiText("关闭通知", "Dismiss notification")} onClick={() => set(undefined)}><X/></IconButton>}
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
    value.nextCursor && value.nextCursor !== cursor ? <button type="button" className="more" onClick={() => change({ key, cursor: value.nextCursor!, rows: items })}>{uiText("加载更多", "Load more")}</button> : null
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
      page.cursor && <button type="button" className="more" onClick={() => fetchPage(host.scope, page)}>{uiText("加载更多 ·", "Load more ·")} {host.name}</button>}
  </div>)
  return { items, footer, value: entries.every(e => e.page && !e.page.pending) && entries.some(e => !e.page?.error),
    creators: entries.filter(e => e.page?.canCreate && !e.host.readOnly).map(e => e.host) }
}
