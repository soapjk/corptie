import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Popover } from '@base-ui/react/popover'
import { ChevronDown, LayoutGrid, List, PanelLeft, RefreshCw, Search as SearchIcon } from 'lucide-react'
import { cn, Field, IconButton, Lights } from '../ui/common'
import { RailIcon } from '../ui/SidebarIcons'
import { fit, sidebar, sidebarLimit } from '../features/console/layout'
import { Split } from '../features/console/Split'
import { DeviceSelector } from '../features/console/Devices'

export const pages = [
  ['console','工作台'], ['automations','自动化'], ['worktrees','Worktree'],
  ['resources','资源管理'], ['settings','设置']
] as const
export type Tab = typeof pages[number][0]
export type Search = { label: string; value: string; onChange: (q: string) => void }
export type ViewMode = { cards: boolean; change: (cards: boolean) => void }
export function useViewMode(key: string): ViewMode {
  const [cards, set] = useState(() => localStorage.getItem(key) === 'true')
  return { cards, change(value) { set(value); localStorage.setItem(key, String(value)) } }
}

type Configuration = {
  view?: ViewMode; navigation?: ReactNode; openSearch?: () => void
  search?: Search; cancel?: () => void; focusRequest?: number
  primary?: ReactNode; tools?: ReactNode; account?: ReactNode; refresh?: () => void
}
const Header = createContext<((config: Configuration) => void) | null>(null)
const Visibility = createContext<{ folded: boolean; restore: () => void } | null>(null)
export function useSidebar() { return useContext(Visibility)! }

// Only the active page supplies bindings. Its query, selection and scroll position
// stay with that page. The window owns the input, titlebar, divider and navigation.
export function SidebarSource(props: Configuration) {
  const publish = useContext(Header)
  useLayoutEffect(() => { publish?.(props) }, [publish, props])
  return null
}

function SidebarHeader({ config, current, title, folded }: {
  config: Configuration; current: Tab; title: string; folded: boolean
}) {
  const field = useRef<HTMLInputElement>(null)
  const work = current === 'console'
  const { search, cancel, primary, tools, account, refresh, focusRequest } = config
  const searching = work && !!cancel && !folded
  useLayoutEffect(() => {
    if (searching) field.current?.select()
  }, [searching, focusRequest])
  const reload = refresh && <IconButton label="刷新" onClick={refresh}><RefreshCw size={15}/></IconButton>
  return <div className="sidebar-header" hidden={folded}
    onKeyDown={e => { if (e.key === 'Escape' && !e.nativeEvent.isComposing) cancel?.() }}>
    <header className={work ? 'outline-toolbar' : 'panel-tools'}>
      {!work && <h2 className="clip">{title}</h2>}
      {!folded && (work ? tools : primary)}
      {!folded && !work && (!primary || !search) && reload}
    </header>
    {!folded && work && <div className="account-row">{account}{primary}</div>}
    <div className="sidebar-search" hidden={!search}>
      <Field ref={field} value={search?.value ?? ''} onChange={q => search?.onChange(q)} label={search?.label}/>
      {work && cancel && <button onClick={cancel}>取消</button>}
      {!folded && !work && primary && reload}
    </div>
  </div>
}

function CompactTools({ current, config }: { current: Tab; config: Configuration }) {
  const [open, show] = useState(false)
  const category = { settings:'分类', worktrees:'仓库', automations:'计划', resources:'资源', console:'' }[current]
  const label = current === 'settings' ? '设置分类' : '选择' + category
  return <div className="compact-tools">
    {current === 'console' ?
      <IconButton label="搜索项目和会话记录" onClick={config.openSearch}><SearchIcon size={16}/></IconButton> :
      <Popover.Root open={open} onOpenChange={show}>
        <Popover.Trigger className="category-trigger" aria-label={label}>{category}<ChevronDown size={13}/></Popover.Trigger>
        <Popover.Portal><Popover.Positioner sideOffset={6} align="start" className="toolbar-layer">
          <Popover.Popup className="toolbar-popup panel-picker" aria-label={label}
            onClick={e => { if ((e.target as Element).closest('.nav-row')) show(false) }}>
            {config.search && <Field {...config.search}/>}
            {config.navigation}
          </Popover.Popup>
        </Popover.Positioner></Popover.Portal>
      </Popover.Root>}
    {config.primary}
    {config.refresh && <IconButton label="刷新" onClick={config.refresh}><RefreshCw size={15}/></IconButton>}
  </div>
}

function Navigation({ current, show, labels, folded, manageDevices }: {
  current: Tab; show: (tab: Tab) => void; labels: boolean; folded: boolean; manageDevices: () => void
}) {
  const [open, setOpen] = useState(false)
  useEffect(() => { if (!folded) setOpen(false) }, [folded])
  const index = pages.findIndex(([id]) => id === current)
  const last = useRef(index)
  const adjacent = Math.abs(index - last.current) === 1
  useLayoutEffect(() => { last.current = index }, [index])
  const title = pages[index][1]
  return <div className="navigation-bar">
    {folded && <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger className="tab-trigger" aria-label={'切换页面 · ' + title}>
        <RailIcon tab={current}/>{title}<ChevronDown size={12}/>
      </Popover.Trigger>
      <Popover.Portal><Popover.Positioner sideOffset={6} align="start" className="toolbar-layer">
        <Popover.Popup className="toolbar-popup" aria-label="切换页面">
          {pages.map(([id, name]) => <button key={id} aria-pressed={id === current}
            onClick={() => { setOpen(false); show(id) }}><RailIcon tab={id}/>{name}</button>)}
        </Popover.Popup>
      </Popover.Positioner></Popover.Portal>
    </Popover.Root>}
    <nav hidden={folded} className={cn('rail', labels && 'labeled')} aria-label="主导航"
      style={{ '--active': index, '--slide': adjacent ? '140ms' : '0ms' } as CSSProperties}>
      {pages.map(([id, name]) => <IconButton key={id} label={name} aria-current={id === current ? 'page' : undefined}
        className="nav-button" onClick={() => show(id)}><RailIcon tab={id}/>{labels && <span>{name}</span>}</IconButton>)}
    </nav>
    <div className="window-device"><DeviceSelector folded={folded} manage={manageDevices}/></div>
  </div>
}

export function SidebarLayout({ current, show, labels, platform, manageDevices, children }: {
  current: Tab; show: (tab: Tab) => void; labels: boolean; platform: string; manageDevices: () => void
  children: ReactNode
}) {
  const [viewport, set] = useState(innerWidth)
  const [preferred, resize] = useState(() => {
    const saved = Number(localStorage.getItem('console.sidebar.width'))
    return saved >= sidebar.min && saved <= sidebar.max ? saved : sidebar.initial
  })
  const [collapsed, collapse] = useState(() => localStorage.getItem('main.sidebar.collapsed') === 'true')
  const [config, publish] = useState<Configuration>({})
  const limit = sidebarLimit(viewport)
  const width = collapsed ? 0 : fit(preferred, viewport)
  const folded = !width
  // No page observes a pixel-by-pixel resize.
  const visibility = useMemo(() => ({ folded, restore: () => collapse(false) }), [folded])
  useEffect(() => { localStorage.setItem('main.sidebar.collapsed', String(collapsed)) }, [collapsed])
  useEffect(() => {
    const save = setTimeout(() => localStorage.setItem('console.sidebar.width', String(preferred)), 200)
    return () => clearTimeout(save)
  }, [preferred])
  useEffect(() => {
    const update = () => set(innerWidth)
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])
  const title = pages.find(([id]) => id === current)![1]
  return <div className={cn('shell', folded && 'collapsed', labels && 'with-labels')} data-platform={platform}
    data-tab={current} style={{ '--sidebar': width + 'px' } as CSSProperties}>
    {platform !== 'win32' && <Lights/>}
    <IconButton className="sidebar-toggle" label={folded ? '显示侧栏' : '隐藏侧栏'} aria-expanded={!folded}
      aria-controls={'sidebar-' + current} disabled={!limit} onClick={() => collapse(!folded)}><PanelLeft size={15}/></IconButton>
    <SidebarHeader {...{ current, config, title, folded }}/>
    <div className="segmented view-mode" role="group" aria-label="视图" hidden={!config.view}>
      <button aria-pressed={!config.view?.cards} onClick={() => config.view?.change(false)}><List size={14}/>列表</button>
      <button aria-pressed={!!config.view?.cards} onClick={() => config.view?.change(true)}><LayoutGrid size={14}/>卡片</button>
    </div>
    <Navigation {...{ current, show, labels, folded, manageDevices }}/>
    {folded && <CompactTools current={current} config={config}/>}
    {!folded && <div className="boundary">
      <Split name={current === 'console' ? '会话栏宽' : title + '侧栏'} controls={'sidebar-' + current}
        width={width} min={sidebar.min} max={limit} change={resize}/>
    </div>}
    <Visibility.Provider value={visibility}>
      <Header.Provider value={publish}>{children}</Header.Provider>
    </Visibility.Provider>
  </div>
}

export function Page({ id, active, children }: { id: Tab; active: boolean; children: ReactNode }) {
  const publish = useContext(Header)
  return <div className="page" data-page={id} hidden={!active}>
    <Header.Provider value={active ? publish : null}>{children}</Header.Provider>
  </div>
}
