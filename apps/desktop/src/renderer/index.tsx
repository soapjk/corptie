import { uiText } from '../bridge/locale'
import { enableBaseline } from './app/baseline'
import { createRoot } from 'react-dom/client'
import { App } from './app/App'
import { CloudLogin } from './features/settings/CloudLogin'
import './ui/base.css'
import './features/console/layout.css'
import './features/conversation/thread.css'
import './features/management/pages.css'

const root = createRoot(document.getElementById('root')!)
if (location.pathname === '/login' || location.pathname === '/recover') {
  root.render(<CloudLogin recoveryOnly={location.pathname === '/recover'}/>)
} else {
  window.desktop.boot().then(boot => {
    document.documentElement.dataset.platform = boot.platform
    if (boot.runtime?.baseline && boot.host.local && !boot.floating) enableBaseline(boot.host.scope)
    root.render(<App initial={boot}/>)
  }).catch(() => {
    root.render(<p role="alert">{uiText("桌面服务未就绪，请重新启动 Corptie。", "Desktop service unavailable. Restart Corptie.")}</p>)
  })
}
