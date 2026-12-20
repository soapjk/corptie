import { createContext, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Popover } from '@base-ui/react/popover'
import { ChevronDown } from 'lucide-react'
import { cn, IconButton, Lights } from '../ui/common'
import { RailIcon } from '../ui/SidebarIcons'
import { fit, sidebar, sidebarLimit } from '../features/console/layout'
import { Split } from '../features/console/Split'

export const pages = [
  ['console','工作台'], ['automations','自动化'], ['worktrees','Worktree'],
  ['resources','资源管理'], ['settings','设置']
] as const
export type Tab = typeof pages[number][0]
const Size = createContext<{ width: number; limit: number; resize: (v: number) => void } | null>(null)
// Only separators observe drag frames. Page contents depend on collapse transitions.
const Visibility = createContext<{ folded: boolean; restore: () => void } | null>(null)
export function useSidebar() { return useContext(Visibility)! }

export function Boundary({ name }: { name: string }) {
  const { width, limit, resize } = useContext(Size)!
  return <div className={cn('boundary', !width && 'folded')}>
    <Split name={name} width={width} min={sidebar.min} max={limit} change={resize}/>
  </div>
}

function Navigation({ current, show, labels, folded }: {
  current: Tab; show: (tab: Tab) => void; labels: boolean; folded: boolean
}) {
  const [open, setOpen] = useState(false)
  const title = pages.find(([id]) => id === current)![1]
  if (folded) return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger className="tab-trigger" aria-label={'切换页面 · ' + title}>
      <RailIcon tab={current}/>{title}<ChevronDown size={12}/>
    </Popover.Trigger>
    <Popover.Portal><Popover.Positioner sideOffset={6} align="start" className="toolbar-layer">
      <Popover.Popup className="toolbar-popup" aria-label="切换页面">
        {pages.map(([id, name]) => <button key={id} aria-pressed={id === current}
          onClick={() => { setOpen(false); show(id) }}><RailIcon tab={id}/>{name}</button>)}
      </Popover.Popup>
    </Popover.Positioner></Popover.Portal>
  </Popover.Root>
  return <nav className={cn('rail', labels && 'labeled')} aria-label="主导航"
    style={{ '--active': pages.findIndex(([id]) => id === current) } as CSSProperties}>
    {pages.map(([id, name]) => <IconButton key={id} label={name} aria-current={id === current ? 'page' : undefined}
      className="nav-button" onClick={() => show(id)}><RailIcon tab={id}/>{labels && <span>{name}</span>}</IconButton>)}
  </nav>
}

export function SidebarLayout({ current, show, labels, platform, children }: {
  current: Tab; show: (tab: Tab) => void; labels: boolean; platform: string; children: ReactNode
}) {
  const [viewport, set] = useState(innerWidth)
  const [preferred, resize] = useState(() => {
    const saved = Number(localStorage.getItem('console.sidebar.width'))
    return saved >= sidebar.min && saved <= sidebar.max ? saved : sidebar.initial
  })
  const remembered = useRef(preferred)
  const width = fit(preferred, viewport)
  const folded = !width
  const visibility = useMemo(() => ({ folded, restore: () => { if (folded) resize(remembered.current) } }), [folded])
  useEffect(() => {
    if (!preferred) return
    remembered.current = preferred
    const save = setTimeout(() => localStorage.setItem('console.sidebar.width', String(preferred)), 200)
    return () => clearTimeout(save)
  }, [preferred])
  useEffect(() => {
    const update = () => set(innerWidth)
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])
  return <div className={cn('shell', !width && 'collapsed', labels && 'with-labels')} data-platform={platform}
    style={{ '--sidebar': width + 'px' } as CSSProperties}>
    {platform !== 'win32' && <Lights/>}
    <Navigation {...{ current, show, labels }} folded={!width}/>
    <Visibility.Provider value={visibility}>
      <Size.Provider value={{ width, resize, limit: sidebarLimit(viewport) }}>{children}</Size.Provider>
    </Visibility.Provider>
  </div>
}
