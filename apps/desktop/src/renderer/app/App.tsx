import { useEffect, useState } from 'react'
import { RailIcon } from '../ui/SidebarIcons'
import type { Boot, Theme } from '../../bridge/api'
import { cn, IconButton, Lights } from '../ui/common'
import { Workbench, type Navigation } from '../features/console/Workbench'
import { clearDrafts } from '../features/conversation/Composer'
import { Conversation } from '../features/conversation/Conversation'
import { Manage } from '../features/management/Manage'
import { Settings } from '../features/settings/Settings'

const pages = [
  ['console','工作台'], ['automations','自动化'], ['worktrees','Worktree'],
  ['resources','资源管理'], ['settings','设置']
] as const
type Tab = typeof pages[number][0]
const api = window.desktop
function savedTheme(): Theme {
  const t = localStorage.getItem('appearance')
  return t === 'light' || t === 'dark' ? t : 'system'
}
export function App({ initial }: { initial: Boot }) {
  const [host, setHost] = useState(initial.host)
  const [current, select] = useState<Tab>('console')
  const [mounted, visit] = useState<Set<Tab>>(new Set(['console']))
  const [nav, go] = useState<Navigation>()
  const [theme, setTheme] = useState<Theme>(savedTheme)
  const [labels, showLabels] = useState(() => localStorage.getItem('ui.navigation.showLabels') === 'true')
  function changeLabels(on: boolean) {
    localStorage.setItem('ui.navigation.showLabels', String(on))
    showLabels(on)
  }
  const { floating } = initial
  const [label, updateLabel] = useState(initial.label)
  function show(tab: Tab) {
    select(tab)
    visit(prev => prev.has(tab) ? prev : new Set([...prev, tab]))
  }
  function thread(id?: string) {
    show('console')
    go({ id, query: !id, token: performance.now() })
  }
  useEffect(() => api.onEvent(e => {
    if (e.kind === 'host') {
      clearDrafts(); setHost(e.host); go(undefined); visit(new Set(['console'])); select('console')
    }
    if (e.kind === 'renamed' && e.id === floating) updateLabel(old => old && { ...old, title: e.title })
    if (e.kind === 'theme') setTheme(e.theme)
  }), [])
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem('appearance', theme)
    if (!floating) void api.theme(theme)
  }, [theme, floating])
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (floating || !(e.metaKey || e.ctrlKey) || document.querySelector('[role=dialog]') || e.isComposing) return
      if (e.key === 'k' || e.key === 'f') { e.preventDefault(); thread() }
      if (e.key === ',') { e.preventDefault(); show('settings') }
      if (/^[1-5]$/.test(e.key)) { e.preventDefault(); show(pages[Number(e.key)-1][0]) }
    }
    document.addEventListener('keydown', shortcut)
    return () => document.removeEventListener('keydown', shortcut)
  }, [floating])
  if (floating && label) return <div className="floating">
    <Conversation item={{ id: floating, title: label.title }} project={label.project}
      scope={host.scope} demo={host.demo} floating/>
  </div>
  return <div className="shell">
    <nav className={cn("rail", labels && "labeled")} aria-label="主导航"><Lights/>
      {pages.map(([key, name]) =>
        <IconButton key={key} label={name} aria-current={current === key ? 'page' : undefined}
          className={cn('nav-button', current === key && 'selected')} onClick={() => show(key)}><RailIcon tab={key}/>{labels && <span>{name}</span>}</IconButton>)}
    </nav>
    <div className="manage-notices"/>
    <div className="pages" key={host.scope}>
      {pages.map(([key]) => mounted.has(key) && <div className="page" key={key} hidden={current !== key}>
        {key === 'console' ? <Workbench host={host} navigation={nav}/> :
          key === 'settings' ? <Settings labels={labels} changeLabels={changeLabels} host={host} theme={theme} change={setTheme}/> :
          <Manage host={host} type={key} open={thread}/>}
      </div>)}
    </div>
  </div>
}
