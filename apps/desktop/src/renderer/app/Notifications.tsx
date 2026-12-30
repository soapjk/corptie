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
    <Popover.Trigger className="icon notification-button" aria-label="通知" aria-description={history.unread ? '有未读通知' : undefined}>
      <Bell size={18}/>{history.unread && <span className="unread"/>}
    </Popover.Trigger>
    <Popover.Portal><Popover.Positioner className="toolbar-layer" sideOffset={6} align="end">
      <Popover.Popup className="toolbar-popup notice-history" aria-label="通知">
        <div className="picker-title"><strong>通知</strong>
          {!!history.rows.length && <button onClick={() => update({ ...history, rows: [], unread: false })}>全部清除</button>}
          <Popover.Close className="icon" aria-label="关闭面板"><X size={14}/></Popover.Close>
        </div>
        {!history.rows.length && <p className="muted">暂无操作通知</p>}
        {history.rows.map(({ text, failed }, i) => <p key={i}>
          {failed ? <CircleAlert size={15} className="warning"/> : <CircleCheck size={15}/>}{text}
        </p>)}
      </Popover.Popup>
    </Popover.Positioner></Popover.Portal>
  </Popover.Root>
}
