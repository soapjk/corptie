import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { CircleCheck, CircleAlert, RefreshCw, X } from 'lucide-react'
import type { Listing } from '../../../bridge/api'
import { cn, explain, IconButton, Modal, Status, useLoad } from '../../ui/common'
import { Split } from '../console/Split'

const labels: Record<string,string> = { active: '启用中', ready: '就绪', available: '可用', disabled: '未启用',
  unavailable: '不可用', failed: '执行失败', running: '执行中', completed: '已完成', error: '异常', cancelled: '已取消',
  expired: '已过期', claimed: '准备执行', queued: '排队中', succeeded: '成功', pending: '等待中', skipped: '已跳过',
  delivered: '已交付', approved: '已批准', draft: '草稿', kept: '已保留', archived: '已归档', missing: '不可用',
  integrated: '已合并', blocked: '已阻止', conflicted: '存在冲突', needs_review: '待检查', succeeded_with_warnings: '完成，有警告' }
export function label(status?: string) { return status ? labels[status] ?? status : '' }
export function date(value?: string) {
  return value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—'
}
export function Panel({ name, navigation, children }: { name: string; navigation: ReactNode; children: ReactNode }) {
  const [width, setWidth] = useState(() => Math.max(216, Math.min(276, Math.round(innerWidth * .225))))
  return <div className="manage" style={{ gridTemplateColumns: width + 'px 0 minmax(0,1fr)' }}>
    <aside hidden={!width}>{navigation}</aside>
    <div className={cn('boundary', !width && 'folded')}>
      <Split name={name + '侧栏'} min={204} max={330} width={width} change={setWidth}/>
    </div>
    <main>{children}</main>
  </div>
}
export function Header({ title, refresh, children }: { title: string; refresh?: () => void; children?: ReactNode }) {
  return <header><h2>{title}</h2><div className="manage-actions">{children}
    {refresh && <IconButton label="刷新" onClick={refresh}><RefreshCw size={15}/></IconButton>}
  </div></header>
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
