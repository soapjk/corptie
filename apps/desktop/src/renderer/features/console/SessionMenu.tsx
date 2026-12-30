import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { GitFork, Archive, ArchiveRestore, Copy, Pencil, Pin, PinOff, RefreshCw, SquareArrowOutUpRight } from 'lucide-react'
import type { Session, SessionChange } from '../../../bridge/api'
import { useFloatingState } from '../conversation/useFloatingState'
import { Modal } from '../../ui/common'

export type MenuPoint = { session: Session; origin: HTMLButtonElement; x: number; y: number }
export function menuTrigger(session:Session, menu?:(point:MenuPoint)=>void) {
  if (!menu || session.summaryOnly) return {}
  return {
    'aria-haspopup':'menu' as const,
    onContextMenu:(e:React.MouseEvent<HTMLButtonElement>)=>{
      e.preventDefault()
      menu({session,origin:e.currentTarget,x:e.clientX,y:e.clientY})
    },
    onKeyDown:(e:React.KeyboardEvent<HTMLButtonElement>)=>{
      if (e.key !== 'ContextMenu' && !(e.key === 'F10' && e.shiftKey)) return
      e.preventDefault()
      const {left,bottom} = e.currentTarget.getBoundingClientRect()
      menu({session,origin:e.currentTarget,x:left+16,y:bottom})
    }
  }
}
export type MenuAction = 'child' | 'rename' | 'pin' | 'archive' | 'float' | 'closeFloat' | 'refresh' | 'copy'
export function SessionMenu({ point, pinned, archived, busy, manage, close, run, sharedPin }: {
  point: MenuPoint; sharedPin: boolean; pinned: boolean; archived: boolean; busy: boolean; manage: boolean
  close: () => void; run: (action: MenuAction) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const { session, x, y, origin } = point
  const floating = useFloatingState(archived ? undefined : session.id)
  const standalone = !session.projectId && session.sessionKind === 'assistantChat'
  const owned = session.projectId && session.sessionKind !== 'projectChat' && session.sessionPurpose !== 'coordinationShadow' && manage
  useLayoutEffect(() => {
    const menu = ref.current!
    const place = () => {
      menu.style.top = Math.max(6, Math.min(y, innerHeight - menu.offsetHeight - 6)) + 'px'
      menu.style.left = Math.max(6, Math.min(x, innerWidth - menu.offsetWidth - 6)) + 'px'
    }
    place()
    menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true })
    const outside = (e: Event) => { if (!menu.contains(e.target as Node)) close() }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('scroll', outside, true)
    window.addEventListener('resize', place)
    window.addEventListener('blur', close)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('scroll', outside, true)
      window.removeEventListener('resize', place)
      window.removeEventListener('blur', close)
    }
  }, [x, y, close])
  return createPortal(<div className="session-menu" ref={ref} role="menu" aria-label="会话操作"
    onContextMenu={e => e.preventDefault()} onKeyDown={e => {
      const keys = ['ArrowUp','ArrowDown','Home','End','Escape','Tab']
      if (!keys.includes(e.key)) return
      e.preventDefault()
      if (e.key === 'Escape' || e.key === 'Tab') { close(); origin.focus({ preventScroll: true }); return }
      const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
      const index = items.indexOf(document.activeElement as HTMLButtonElement)
      const to = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 :
        (index + items.length + (e.key === 'ArrowDown' ? 1 : -1)) % items.length
      items[to]?.focus()
    }}>
    {!archived && manage && owned && session.workerSessionId && session.workerSessionId===session.logicalSessionId &&
      !session.parentLogicalSessionId && !session.shadowOwnerSessionId && <button role="menuitem" disabled={busy}
        onClick={()=>run('child')}><GitFork size={14}/>创建子任务…</button>}
    {!archived && (owned || standalone) && <button role="menuitem" disabled={busy}
      onClick={() => run('rename')}><Pencil size={14}/>重命名</button>}
    {!archived && <>
      <button role="menuitem" disabled={floating == null} onClick={() => run(floating ? 'closeFloat' : 'float')}>
        <SquareArrowOutUpRight size={14}/>{floating ? '关闭悬浮窗' : '开启悬浮窗'}</button>
      <button role="menuitem" onClick={() => run('refresh')}><RefreshCw size={14}/>刷新会话</button>
      <button role="menuitem" disabled={busy} onClick={() => run('pin')}>{pinned ? <PinOff size={14}/> : <Pin size={14}/>}
        {pinned ? '取消置顶' : sharedPin ? '置顶会话' : '在本窗口置顶'}</button>
    </>}
    <button role="menuitem" onClick={() => run('copy')}><Copy size={14}/>复制名称</button>
    {owned && <button role="menuitem" disabled={busy || session.executionStatus === 'running'}
      onClick={() => run('archive')}>{archived ? <ArchiveRestore size={14}/> : <Archive size={14}/>}
      {archived ? '恢复会话' : '归档会话'}</button>}
  </div>, document.body)
}

export function ChangeDialog({ session, action, close, submit }: {
  session: Session; action: 'rename' | 'archive' | 'restore'; close: () => void; submit: (change: SessionChange) => void
}) {
  const [title, edit] = useState(session.title)
  const rename = action === 'rename'
  const archive = action === 'archive'
  const valid = !rename || (!!title.trim() && title.trim() !== session.title)
  return <Modal label={rename ? '重命名会话' : archive ? '归档会话' : '恢复会话'} close={close}>
    <form onSubmit={e => {
      e.preventDefault()
      if (valid) submit(rename ? { action, title: title.trim() } : { action: 'archive', archived: archive })
    }}>
      <fieldset>
        {rename ? <label>名称<input autoFocus value={title} onFocus={e => e.target.select()} required maxLength={512}
          onChange={e => edit(e.target.value)}/></label> :
          <p>「{session.title}」{archive ? '将移至归档列表，当前悬浮窗会关闭。' : '将回到活动会话列表。'}</p>}
        <footer><button type="button" onClick={close}>取消</button><button className="primary" disabled={!valid}>
          {rename ? '保存' : archive ? '归档' : '恢复'}</button></footer>
      </fieldset>
    </form>
  </Modal>
}
