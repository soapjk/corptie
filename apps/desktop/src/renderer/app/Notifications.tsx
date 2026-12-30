import { uiText } from '../../bridge/locale'
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { Popover } from '@base-ui/react/popover'
import { Bell, CircleAlert, CircleCheck, X } from 'lucide-react'
import { useDevices } from '../features/console/Devices'

type Result = { text: string; failed: boolean }
type Entries = { scope: string; rows: Result[]; unread: boolean }
const Scope = createContext('')
const Inbox = createContext<React.Dispatch<React.SetStateAction<Entries>> | null>(null)
const History = createContext<Entries | null>(null)

// Only retain operation results already displayed in this window. Never use
// a session's read receipt or a pending approval as a notification.
export function Notifications({ children }: { children: ReactNode }) {
  const { active } = useDevices()
  const scope = JSON.stringify(active.map(d => d.scope))
  const [history, update] = useState<Entries>({ scope, rows: [], unread: false })
  if (history.scope !== scope) update({ scope, rows: [], unread: false })
  return <Scope.Provider value={scope}>
    <Inbox.Provider value={update}><History.Provider value={history}>{children}</History.Provider></Inbox.Provider>
  </Scope.Provider>
}

export function useOperationResult(text?: string, phase?: 'busy' | 'success' | 'error') {
  const update = useContext(Inbox)
  const scope = useContext(Scope)
  const started = useRef(scope)
  useEffect(() => {
    if (!phase || phase === 'busy') started.current = scope
    else if (text && started.current === scope) {
      update?.(prev => prev.scope !== scope ? prev : {
        scope, unread: true, rows: [{ text, failed: phase === 'error' }, ...prev.rows.slice(0, 29)]
      })
    }
  }, [scope, update, text, phase])
}

export function NotificationButton() {
  const history = useContext(History)!
  const update = useContext(Inbox)!
  return <Popover.Root onOpenChange={open => {
    if (open) update(prev => prev.unread ? { ...prev, unread: false } : prev)
  }}>
    <Popover.Trigger className="icon notification-button" aria-label={uiText("通知", "Notifications")} aria-description={history.unread ? uiText('有未读通知', "Unread notifications") : undefined}>
      <Bell size={18}/>{history.unread && <span className="unread"/>}
    </Popover.Trigger>
    <Popover.Portal><Popover.Positioner className="toolbar-layer" sideOffset={6} align="end">
      <Popover.Popup className="toolbar-popup notice-history" aria-label={uiText("通知", "Notifications")}>
        <div className="picker-title"><strong>{uiText("通知", "Notifications")}</strong>
          {!!history.rows.length && <button onClick={() => update({ ...history, rows: [], unread: false })}>{uiText("全部清除", "Clear All")}</button>}
          <Popover.Close className="icon" aria-label={uiText("关闭面板", "Close panel")}><X size={14}/></Popover.Close>
        </div>
        {!history.rows.length && <p className="muted">{uiText("暂无操作通知", "No operation notifications")}</p>}
        {history.rows.map(({ text, failed }, i) => <p key={i}>
          {failed ? <CircleAlert size={15} className="warning"/> : <CircleCheck size={15}/>}{text}
        </p>)}
      </Popover.Popup>
    </Popover.Positioner></Popover.Portal>
  </Popover.Root>
}
