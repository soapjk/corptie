import { useEffect, useState } from 'react'
import { Lights } from '../ui/common'
import { SidebarLayout, pages, type Tab } from './Sidebar'
import { DeviceProvider, DeviceSelector } from '../features/console/Devices'
import { AccountProvider } from '../features/settings/Account'
import type { Boot, Theme } from '../../bridge/api'
import { Workbench, type Navigation } from '../features/console/Workbench'
import { clearDrafts } from '../features/conversation/Composer'
import { Conversation } from '../features/conversation/Conversation'
import { Manage } from '../features/management/Manage'
import { Settings } from '../features/settings/Settings'

const api = window.desktop
function savedTheme(): Theme {
  const t = localStorage.getItem('appearance')
  return t === 'light' || t === 'dark' ? t : 'system'
}
export function App({ initial }: { initial: Boot }) {
  const [accountRequest, request] = useState(0)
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
  const [online, setOnline] = useState(true)
  const [label, updateLabel] = useState(initial.label)
  function show(tab: Tab) {
    select(tab)
    visit(prev => prev.has(tab) ? prev : new Set([...prev, tab]))
  }
  function account() { show('settings'); request(v => v + 1) }
  function archive() { show('console'); go({ archive: true, token: performance.now() }) }
  function thread(id?: string) {
    show('console')
    go({ id, query: !id, token: performance.now() })
  }
  useEffect(() => api.onEvent(e => {
    if (e.kind === 'host') {
      clearDrafts(); setHost(e.host); go(undefined); visit(new Set(['console'])); select('console')
    }
    if (e.kind === 'availability' && floating) setOnline(e.online)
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
  if (floating && !online) return <div className="floating">
    <header className="thread-top">{initial.platform !== 'win32' && <Lights/>}</header>
    <div className="empty" role="status"><h2>设备已离线</h2><p>草稿已保留，请在工作台刷新设备。</p></div>
  </div>
  if (floating && label) return <div className="floating">
    <Conversation item={{ id: floating, title: label.title, device: label.project.device }} project={label.project}
      scope={host.scope} demo={host.demo} floating/>
  </div>
  return <AccountProvider><SidebarLayout {...{ current, show, labels }} platform={initial.platform}>
    <DeviceProvider key={host.scope} scope={host.scope}>
    <div className="window-device"><DeviceSelector/></div>
    <div className="manage-notices"/>
    <div className="pages" key={host.scope}>
      {pages.map(([key]) => mounted.has(key) && <div className="page" key={key} hidden={current !== key}>
        {key === 'console' ? <Workbench host={host} navigation={nav} account={account}/> :
          key === 'settings' ? <Settings active={current === key} accountRequest={accountRequest} archive={archive} labels={labels} changeLabels={changeLabels} host={host} theme={theme} change={setTheme}/> :
          <Manage host={host} type={key} active={current === key} open={thread}/>}
      </div>)}
    </div>
    </DeviceProvider>
  </SidebarLayout></AccountProvider>
}
