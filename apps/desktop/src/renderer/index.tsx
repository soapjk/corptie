import { createRoot } from 'react-dom/client'
import { App } from './app/App'
import './ui/base.css'
import './features/console/layout.css'
import './features/conversation/thread.css'
import './features/management/pages.css'

const root = createRoot(document.getElementById('root')!)
window.desktop.boot().then(boot => {
  document.documentElement.dataset.platform = boot.platform
  root.render(<App initial={boot}/>)
}).catch(() => {
  root.render(<p role="alert">桌面服务未就绪，请重新启动 Corptie。</p>)
})
