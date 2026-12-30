import { uiText } from '../../../bridge/locale'
import { useRef, type ReactNode, type PointerEvent } from 'react'
import { ChevronRight, Plus } from 'lucide-react'
import { Badge, IconButton } from '../../ui/common'
import type { Project } from '../../../bridge/api'
import { ProjectMarkers } from './ProjectMarkers'
import type { Group } from './outline'

type Props = {
  items: Group[]; expanded: Set<string>; toggle: (id: string) => void
  reorder?: (ids: string[]) => void; render: (group: Group) => ReactNode
  create?: (p: Project) => void; known: Set<string>
}
type Drag = {
  y: number; index: number; target: number; rows: HTMLElement[]
  centers: number[]; height: number; moved: boolean; items: Group[]
}

export function ProjectGroups({ items, expanded, toggle, reorder, render, create, known }: Props) {
  const drag = useRef<Drag | null>(null)
  const ignore = useRef(false)
  function move(e: PointerEvent) {
    const d = drag.current
    if (!d) return
    const dy = e.clientY - d.y
    if (!d.moved && Math.abs(dy) < 5) return
    d.moved = true
    const active = d.rows[d.index]
    active.classList.add('moving')
    active.style.transform = 'translateY(' + dy + 'px)'
    // Group heights vary. Measure once at pointer-down and only move the
    // siblings whose positions change as the original crosses each midpoint.
    let target = d.index
    const edge = d.centers[d.index] + dy + Math.sign(dy) * d.height / 2
    while (dy > 0 && target < d.rows.length - 1 && edge >= d.centers[target + 1]) target++
    while (dy < 0 && target > 0 && edge <= d.centers[target - 1]) target--
    if (target === d.target) return
    d.target = target
    d.rows.forEach((node, i) => {
      if (i === d.index) return
      const offset = i > d.index && i <= target ? -d.height : i < d.index && i >= target ? d.height : 0
      node.style.transform = offset ? 'translateY(' + offset + 'px)' : ''
    })
  }
  function finish(cancel = false) {
    const d = drag.current
    if (!d) return
    drag.current = null
    ignore.current = d.moved || cancel
    d.rows[d.index].classList.remove('moving')
    for (const node of d.rows) node.style.transform = ''
    if (cancel || !d.moved || d.index === d.target || d.items !== items) return
    const next = items.map(g => g.project.id)
    next.splice(d.target, 0, ...next.splice(d.index, 1))
    reorder?.(next)
  }
  return <div className="project-groups" onKeyDown={e => { if (e.key === 'Escape') finish(true) }}>{items.map((group, index) => {
    const p = group.project, open = expanded.has(p.id)
    return <section className="project-group" key={p.id} data-project={p.id}>
      <div className="project-heading">
        <button className="project-name" aria-expanded={open} title={p.name}
          onPointerDown={e => {
            if (e.button !== 0) return
            ignore.current = false
            if (!reorder || items.length < 2 || !e.isPrimary) return
            const button = e.currentTarget
            const rows = Array.from(button.closest('.project-groups')!.children) as HTMLElement[]
            const centers = rows.map(row => row.offsetTop + row.offsetHeight / 2)
            drag.current = { y: e.clientY, index, target: index, rows, centers,
              height: rows[index].offsetHeight, moved: false, items }
            button.setPointerCapture(e.pointerId)
          }} onPointerMove={move} onPointerUp={() => finish()} onLostPointerCapture={() => finish(true)}
          onClick={e => { if (!ignore.current || e.detail === 0) toggle(p.id); ignore.current = false }}>
          <Badge project={p}/><span className="clip">{p.name}</span>
          <ProjectMarkers project={p}/><ChevronRight size={12} className="chevron" aria-hidden="true"/>
          {!open && group.unread && <span className="unread" aria-label={uiText("有未读会话", "Unread sessions")}/>}
        </button>
        {create && known.has(p.id) && <IconButton label={uiText('在「', "New session in 「") + p.name + uiText('」中新建会话', "」")} onClick={() => create(p)}>
          <Plus size={14}/>
        </IconButton>}
      </div>
      {open && render(group)}
    </section>
  })}</div>
}
