import { uiText } from '../../bridge/locale'
import { LocalAssistant } from '../features/conversation/LocalAssistant'
import { baseline } from './baseline'
import { useEffect, useState } from 'react'
import { Notifications } from './Notifications'
import { Badge, Lights } from '../ui/common'
import { Page, SidebarLayout, pages, type Tab } from './Sidebar'
import { DeviceProvider } from '../features/console/Devices'
import { AccountProvider } from '../features/settings/Account'
import type { Boot, Theme } from '../../bridge/api'
import { Workbench, type Navigation } from '../features/console/Workbench'
import { clearDrafts } from '../features/conversation/composerDrafts'
import { Conversation } from '../features/conversation/Conversation'
import { Manage } from '../features/management/Manage'
import { useReadingAppearance } from '../features/settings/Reading'
import { Settings } from '../features/settings/Settings'

const api = window.desktop
function savedTheme(): Theme {
  const t = localStorage.getItem('appearance')
  return t === 'light' || t === 'dark' ? t : 'system'
}
export function App({ initial }: { initial: Boot }) {
  useReadingAppearance()
  const [settingsRequest, request] = useState<{ page: 'account' | 'devices' }>()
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
  const [compact,fold] = useState(initial.compact)
  const [pinned,rememberPin] = useState(initial.pinned)
  const [online, setOnline] = useState(initial.host.online)
  const [label, updateLabel] = useState(initial.label)
  useEffect(() => { baseline?.ready() }, [])
  useEffect(() => { baseline?.commitPage(current === 'console') }, [current])
  function show(tab: Tab) {
    baseline?.navigate()
    select(tab)
    visit(prev => prev.has(tab) ? prev : new Set([...prev, tab]))
  }
  function account() { show('settings'); request({ page: 'account' }) }
  function manageDevices() { show('settings'); request({ page: 'devices' }) }
  function archive() { show('console'); go({ archive: true, token: performance.now() }) }
  function thread(id?: string) {
    show('console')
    go({ id, query: !id, token: performance.now() })
  }
  useEffect(() => api.onEvent(e => {
    if (e.kind === 'navigate' && !floating) {
      if (e.collaboration && !document.querySelector('[role=dialog]')) {
        show('console')
        go({collaboration:true,token:performance.now()})
      } else if (e.session) thread(e.session)
      else show(e.tab)
    }
    if (e.kind === 'host') {
      clearDrafts(); request(undefined); setHost(e.host); go(undefined); visit(new Set(['console'])); select('console')
    }
    if (e.kind === 'authorizationRemoved') clearDrafts(e.scope)
    if (e.kind === 'compact' && floating) { fold(e.active); rememberPin(e.pinned) }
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
  if (floating && compact && label) return <div className="session-ball">
    <button autoFocus aria-label={uiText('展开悬浮窗 · ', "Expand floating window · ")+label.title} title={label.title}
      onClick={()=>void api.windowAction('expand')}><Badge project={label.project}/></button>
  </div>
  if (floating && !initial.assistant && !online) return <div className="floating">
    <header className="thread-top"><Lights/></header>
    <div className="empty" role="status"><h2>{uiText("设备已离线", "Device offline")}</h2><p>{uiText("草稿暂存在此窗口，连接恢复后可继续编辑。", "Drafts stay in this window. You can edit them when the device reconnects.")}</p></div>
  </div>
  if (initial.assistant) return <LocalAssistant key={host.scope} scope={host.scope} online={online}/>
  if (floating && label) return <div className="floating">
    <Conversation item={{ id: floating, title: label.title, device: label.project.device }} project={label.project}
      scope={host.scope} demo={host.demo} floating initiallyPinned={pinned}/>
  </div>
  return <AccountProvider><DeviceProvider key={host.scope} scope={host.scope}>
    <Notifications>
      <SidebarLayout {...{ current, show, labels, manageDevices }} platform={initial.platform}>
        <div className="manage-notices"/>
        <div className="pages">
          {pages.map(([key]) => mounted.has(key) && <Page id={key} key={key} active={current === key}>
            {key === 'console' ? <Workbench host={host} navigation={nav} account={account}/> :
              key === 'settings' ? <Settings active={current === key} settingsRequest={settingsRequest} archive={archive}
                labels={labels} changeLabels={changeLabels} host={host} theme={theme} change={setTheme}/> :
              <Manage type={key} active={current === key} open={thread}/>}
          </Page>)}
        </div>
      </SidebarLayout>
    </Notifications>
  </DeviceProvider></AccountProvider>
}
