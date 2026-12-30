import { uiText } from '../../../bridge/locale'
import { useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { ChevronRight, Plus, RotateCcw } from 'lucide-react'
import type { Project } from '../../../bridge/api'
import { rawID } from '../../../bridge/devices'
import { Badge, IconButton } from '../../ui/common'
import type { Group } from './outline'
import { ProjectMarkers } from './ProjectMarkers'
import { arrange, positions, type Cell } from './cardLayout'

const stride = 226
const clamp = (v:number,max:number) => Math.min(max, Math.max(0,v))
const layoutKey = (p:Project) => JSON.stringify([p.device?.id ?? 'demo',rawID(p.id)])
type Drag = { pointer:number; origin:Cell; anchor:Cell; node?:HTMLElement; key?:string; moved:boolean }
type Props = {
  groups:Group[]; render:(group:Group)=>ReactNode; archived:boolean; current?:string|null; reveal?:object
  create?:(project:Project)=>void; known:Set<string>
}
export function ProjectCanvas({groups,render,archived,current,reveal,create,known}:Props) {
  const view = useRef<HTMLDivElement>(null)
  const [width,resize] = useState(280)
  const storage = 'console.cards.' + (archived ? 'history' : 'active')
  const [saved,setSaved] = useState(() => positions(localStorage.getItem(storage)))
  const [onlyUnread,filter] = useState(false)
  const [collapsed,collapse] = useState(new Set<string>())
  const drag = useRef<Drag|null>(null)
  const ignore = useRef(false)
  const columns = Math.max(1,Math.floor((width+8)/252))
  const step = Math.max(164,Math.floor((width+8)/columns))
  const visible = onlyUnread ? groups.filter(g => g.unread) : groups
  const cells = arrange(visible.map(g => layoutKey(g.project)),saved,columns)
  useLayoutEffect(() => {
    const board = view.current!
    const size = new ResizeObserver(entries => {
      const w = Math.floor(entries[0].contentRect.width)
      if (w) resize(w)
    })
    size.observe(board)
    return () => size.disconnect()
  },[])
  useLayoutEffect(() => {
    if (reveal) filter(false)
    if (current) collapse(old => {
      if (!old.has(current)) return old
      const next = new Set(old); next.delete(current); return next
    })
  },[current,reveal])
  useLayoutEffect(() => {
    const board = view.current!
    try {
      const [x,y] = JSON.parse(sessionStorage.getItem(storage + '.view') || '[0,0]')
      if (Number.isFinite(x) && Number.isFinite(y)) board.scrollTo(x,y)
    } catch { /* default viewport */ }
    return () => {
      try { sessionStorage.setItem(storage + '.view',JSON.stringify([board.scrollLeft,board.scrollTop])) } catch { /* optional */ }
    }
  },[storage])
  function save(next:typeof saved) {
    setSaved(next)
    try { localStorage.setItem(storage,JSON.stringify(next)) } catch { /* keep current window's layout */ }
  }
  function place(key:string,cell:Cell) {
    const destination = { x:clamp(cell.x,128), y:clamp(cell.y,20000) }
    const next = { ...saved,[key]:destination }
    for (const [other,at] of cells) if (other !== key && at.x === destination.x && at.y === destination.y) {
      next[other] = cells.get(key)!
      break
    }
    save(next)
  }
  function begin(e:PointerEvent<HTMLElement>,key?:string) {
    if (drag.current || e.button !== 0 || !e.isPrimary) return
    if (!key && e.target !== e.currentTarget) return
    ignore.current = false
    const board = view.current!
    drag.current = { pointer:e.pointerId,key,node:key ? e.currentTarget.closest('section')! : undefined,
      origin:{x:e.clientX,y:e.clientY},anchor:{x:board.scrollLeft,y:board.scrollTop},moved:false }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  function move(e:PointerEvent) {
    const d = drag.current
    if (!d || d.pointer !== e.pointerId) return
    const dx = e.clientX - d.origin.x, dy = e.clientY - d.origin.y
    if (!d.moved && Math.hypot(dx,dy) < 5) return
    d.moved = true
    const board = view.current!
    if (!d.node) { board.scrollTo(d.anchor.x - dx,d.anchor.y - dy); return }
    d.node.style.zIndex = '1'
    d.node.style.transform = 'translate(' + (dx+board.scrollLeft-d.anchor.x) + 'px,' + (dy+board.scrollTop-d.anchor.y) + 'px)'
  }
  function finish(e:PointerEvent,cancel=false) {
    const d = drag.current
    if (!d || d.pointer !== e.pointerId) return
    drag.current = null
    if (!d.moved || !d.node || !d.key) return
    ignore.current = true
    const board = view.current!
    const dx = e.clientX-d.origin.x+board.scrollLeft-d.anchor.x
    const dy = e.clientY-d.origin.y+board.scrollTop-d.anchor.y
    d.node.style.transform = ''
    d.node.style.zIndex = ''
    const at = cells.get(d.key)
    if (at && !cancel) place(d.key,{x:at.x+Math.round(dx/step),y:at.y+Math.round(dy/stride)})
  }
  return <>
    <div className="canvas-options">
      <button aria-pressed={onlyUnread} onClick={() => {filter(!onlyUnread); view.current?.scrollTo(0,0)}}>{uiText("仅未读", "Unread only")}</button>
      <IconButton label={uiText("重置项目位置", "Reset project positions")} onClick={() => { save({}); view.current?.scrollTo(0,0) }}><RotateCcw size={14}/></IconButton>
    </div>
    <div ref={view} className="work-canvas" aria-label={uiText("项目画布", "Project canvas")} role="region" tabIndex={0}
      onPointerDown={e => begin(e)} onPointerMove={move} onPointerUp={e => finish(e)}
      onLostPointerCapture={e => finish(e,true)} onPointerCancel={e => finish(e,true)}>
      {visible.map(group => {
        const {project} = group
        const key = layoutKey(project)
        const cell = cells.get(key)!
        const open = !collapsed.has(project.id)
        return <section key={key} className="project-card" data-project={project.id}
          style={{left:cell.x * step,top:cell.y * stride,width:step-8,maxHeight:stride-8}}>
          <div className="project-heading">
            <button className="project-name" aria-expanded={open} title={uiText("拖动或按 Alt + 方向键移动，点击展开或折叠", "Drag or use Alt + arrow keys to move. Click to expand or collapse.")}
              onPointerDown={e => begin(e,key)} onKeyDown={e => {
                if (!e.altKey || !e.key.startsWith('Arrow')) return
                e.preventDefault()
                place(key,{ x:cell.x + Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft'),
                  y:cell.y + Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp') })
                const button = e.currentTarget
                requestAnimationFrame(() => button.scrollIntoView({block:'nearest',inline:'nearest'}))
              }}
              onClick={e => { if (ignore.current && e.detail) return
                const next = new Set(collapsed)
                if (open) next.add(project.id); else next.delete(project.id)
                collapse(next)
              }}>
              <Badge project={project}/><strong className="clip">{project.name}</strong>
              <ProjectMarkers project={project}/><ChevronRight className="chevron" size={12}/>
            </button>
            {create && known.has(project.id) && <IconButton label={uiText('在「', "New session in 「") + project.name + uiText('」中新建会话', "」")} onClick={() => create(project)}>
              <Plus size={14}/></IconButton>}
          </div>
          {open && <div className="canvas-sessions">{render(group)}</div>}
        </section>
      })}
      {!visible.length && <p className="no-rows">{uiText("没有匹配的项目", "No matching projects")}</p>}
    </div>
  </>
}
